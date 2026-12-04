package email

import (
	"bytes"
	"encoding/hex"
	"errors"
	"html"
	"mime/quotedprintable"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The stored body (§3.3): an envelope frame, then the RFC 5322 message. The frame is written at
// render and read by Send; the relay receives the message only.
const (
	frameVersion  = "PULSUS-ENVELOPE 1"
	maxFrameRcpts = 2 * maxRecipients
	maxMessage    = 4 << 20
	fallbackTitle = "Alert notification"
	dateLayout    = "Mon, 02 Jan 2006 15:04:05 +0000"
	maxLine       = 78
)

// errTooLarge is a message over 4 MiB (unreachable: each template output is at most 256 KiB).
var errTooLarge = errors.New("email: the message is over 4 MiB")

// Render builds the stored body once per job (§3.3): the envelope frame (From and every To and
// Cc mailbox, display names dropped) and a multipart/alternative message of the template engine's
// text and HTML document, quoted-printable. The Subject, the text, the HTML fragment and the
// document's title are the engine's finished, redacted outputs (T16-019); every other byte is a
// mailbox address (exempt), a fixed value or derived from the job key, so nothing passes the
// policy again. The Message-ID is the job key under the lineage's domain; a message after the
// lineage's first replies to it (In-Reply-To, References).
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, _ redact.Policy) (notify.RenderResult, error) {
	c, err := n.configOf(dc.Settings)
	if err != nil {
		return notify.RenderResult{}, err
	}
	title := rn.Title
	if strings.TrimSpace(title) == "" {
		title = fallbackTitle
	}
	domain := rn.MsgDomain
	if d, ok := domainOf(domain); !ok || d != domain || domain == "" {
		domain = MsgDomain(dc.PublicURL)
	}
	var b bytes.Buffer
	b.WriteString(frameVersion + "\r\n")
	b.WriteString("F <" + c.from.String() + ">\r\n")
	for _, r := range c.rcpts {
		b.WriteString("R <" + r.String() + ">\r\n")
	}
	b.WriteString("\r\n")

	now := time.Now()
	if dc.Now != nil {
		now = dc.Now()
	}
	writeHeader(&b, "Date", now.UTC().Format(dateLayout))
	writeHeader(&b, "From", c.from.String())
	writeHeader(&b, "To", list(c.to))
	if len(c.cc) > 0 {
		writeHeader(&b, "Cc", list(c.cc))
	}
	b.WriteString("Subject: " + encodeSubject(title) + "\r\n")
	writeHeader(&b, "Message-ID", "<"+hex.EncodeToString(dc.IdemKey[:])+"@"+domain+">")
	if parent, ok := n.parent(rn, dc); ok && parent != dc.IdemKey {
		ref := "<" + hex.EncodeToString(parent[:]) + "@" + domain + ">"
		writeHeader(&b, "In-Reply-To", ref)
		writeHeader(&b, "References", ref)
	}
	writeHeader(&b, "MIME-Version", "1.0")
	writeHeader(&b, "Auto-Submitted", "auto-generated")
	writeHeader(&b, "X-Auto-Response-Suppress", "All")
	if rn.HTML == "" {
		writeHeader(&b, "Content-Type", "text/plain; charset=utf-8")
		writeHeader(&b, "Content-Transfer-Encoding", "quoted-printable")
		b.WriteString("\r\n")
		if err := qp(&b, rn.Body); err != nil {
			return notify.RenderResult{}, err
		}
		if !bytes.HasSuffix(b.Bytes(), []byte("\r\n")) {
			b.WriteString("\r\n")
		}
	} else {
		boundary := "=_pulsus_" + hex.EncodeToString(dc.IdemKey[:16])
		writeHeader(&b, "Content-Type", `multipart/alternative; boundary="`+boundary+`"`)
		b.WriteString("\r\n")
		doc := `<!DOCTYPE html><html><head><meta charset="utf-8"><title>` + html.EscapeString(title) + `</title></head><body>` + rn.HTML +
			`</body></html>`
		for _, p := range []struct{ ctype, body string }{{"text/plain", rn.Body}, {"text/html", doc}} {
			b.WriteString("--" + boundary + "\r\n")
			writeHeader(&b, "Content-Type", p.ctype+"; charset=utf-8")
			writeHeader(&b, "Content-Transfer-Encoding", "quoted-printable")
			b.WriteString("\r\n")
			if err := qp(&b, p.body); err != nil {
				return notify.RenderResult{}, err
			}
			b.WriteString("\r\n")
		}
		b.WriteString("--" + boundary + "--\r\n")
	}
	if b.Len() > maxMessage {
		return notify.RenderResult{}, errTooLarge
	}
	// The rendered text and HTML are over every selected alert: the message carries them all (#576).
	return notify.RenderResult{Body: b.Bytes(), Fallback: rn.Fallback, Kept: len(rn.Alerts)}, nil
}

// parent is the job key of the lineage's first message for this integration: JobKey(thread,
// integration). An absent thread is unthreaded; a malformed one (not 32 bytes of hex) is warned
// and counted, and the message does not reply.
func (n *Notifier) parent(rn *notify.RenderedNotification, dc *notify.DeliveryCtx) ([32]byte, bool) {
	if rn.Thread == "" {
		return [32]byte{}, false
	}
	raw, err := hex.DecodeString(rn.Thread)
	if err != nil || len(raw) != 32 {
		n.threadInvalid.Inc()
		n.log.Warn("alerting_email_thread_invalid", "org", dc.Org.String(), "job", dc.Job.String())
		return [32]byte{}, false
	}
	return notify.JobKey(raw, dc.Integration), true
}

// list joins mailboxes for To and Cc.
func list(ms []mailbox) string {
	out := make([]string, 0, len(ms))
	for _, m := range ms {
		out = append(out, m.String())
	}
	return strings.Join(out, ", ")
}

// writeHeader writes "Name: value" folded before spaces to at most 78 octets where possible.
func writeHeader(b *bytes.Buffer, name, value string) {
	b.WriteString(fold(name+": "+value) + "\r\n")
}

// fold inserts CRLF before a space (one followed by a non-space) wherever the line would pass 78
// octets; unfolding (removing the CRLFs) gives s back. A run without a space stays whole, and the
// first line keeps at least the header name and the value's first word.
func fold(s string) string {
	var out strings.Builder
	line, segs := 0, 0
	for ; len(s) > 0; segs++ {
		// the next segment: up to the next foldable space (not the first byte)
		end := len(s)
		for i := 1; i < len(s); i++ {
			if s[i] == ' ' && i+1 < len(s) && s[i+1] != ' ' {
				end = i
				break
			}
		}
		seg := s[:end]
		if segs > 1 && line > 0 && seg[0] == ' ' && line+len(seg) > maxLine {
			out.WriteString("\r\n")
			line = 0
		}
		out.WriteString(seg)
		line += len(seg)
		s = s[end:]
	}
	return out.String()
}

// qp writes s quoted-printable: line breaks as CRLF, lines of at most 76 octets.
func qp(b *bytes.Buffer, s string) error {
	w := quotedprintable.NewWriter(b)
	if _, err := w.Write([]byte(s)); err != nil {
		return err
	}
	return w.Close()
}

// subjectSafe are the octets an encoded word carries as they are; all others are =XX.
func subjectSafe(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("!*+/-", c) >= 0
}

// needsEncoding: non-ASCII, "=?" or a control character.
func needsEncoding(s string) bool {
	if strings.Contains(s, "=?") {
		return true
	}
	for i := 0; i < len(s); i++ {
		if c := s[i]; c < 0x20 || c >= 0x7f {
			return true
		}
	}
	return false
}

// encodeSubject is the Subject's value (§3.3): a plain title folded; else the whole title as
// encoded words of at most 75 octets (=?utf-8?q?…?=, no UTF-8 sequence split), one per line
// after the first, so every line is at most 78 octets.
func encodeSubject(title string) string {
	if !needsEncoding(title) {
		return strings.TrimPrefix(fold("Subject: "+title), "Subject: ")
	}
	const pre, post = "=?utf-8?q?", "?="
	limit := maxLine - len("Subject: ") - len(pre) - len(post) // the first line
	var words []string
	var cur strings.Builder
	for i := 0; i < len(title); {
		_, size := utf8.DecodeRuneInString(title[i:])
		var enc strings.Builder
		for _, c := range []byte(title[i : i+size]) {
			if subjectSafe(c) {
				enc.WriteByte(c)
			} else {
				enc.WriteString("=" + strings.ToUpper(hex.EncodeToString([]byte{c})))
			}
		}
		if cur.Len() > 0 && cur.Len()+enc.Len() > limit {
			words = append(words, pre+cur.String()+post)
			cur.Reset()
			limit = 75 - len(pre) - len(post)
		}
		cur.WriteString(enc.String())
		i += size
	}
	words = append(words, pre+cur.String()+post)
	return strings.Join(words, "\r\n ")
}

// errBadFrame is a stored body whose envelope frame is not exactly valid: class internal,
// permanent, and nothing is dialled.
var errBadFrame = errors.New("email: the stored envelope frame is not valid")

// parseFrame splits a stored body into its envelope and message (§3.3), strictly: the first line
// is exactly the version; then one F line, then 1 to 100 R lines, each a mailbox that passes
// checkMailbox and re-serialises to itself, recipients unique; then the empty line; then a
// non-empty message. Parsing stops at the first empty line: frame-like text in the message is
// payload. Headers are never reparsed.
func parseFrame(body []byte) (mailbox, []mailbox, []byte, error) {
	var from mailbox
	var rcpts []mailbox
	seen := map[string]bool{}
	rest := body
	for n := 0; ; n++ {
		i := bytes.Index(rest, []byte("\r\n"))
		if i < 0 {
			return mailbox{}, nil, nil, errBadFrame
		}
		line := string(rest[:i])
		rest = rest[i+2:]
		if strings.ContainsAny(line, "\r\n") {
			return mailbox{}, nil, nil, errBadFrame
		}
		switch {
		case n == 0:
			if line != frameVersion {
				return mailbox{}, nil, nil, errBadFrame
			}
		case line == "":
			if from.Local == "" || len(rcpts) == 0 || len(rest) == 0 {
				return mailbox{}, nil, nil, errBadFrame
			}
			return from, rcpts, rest, nil
		case n == 1:
			m, ok := frameMailbox(line, "F ")
			if !ok {
				return mailbox{}, nil, nil, errBadFrame
			}
			from = m
		default:
			m, ok := frameMailbox(line, "R ")
			if !ok || seen[m.key()] || len(rcpts) == maxFrameRcpts {
				return mailbox{}, nil, nil, errBadFrame
			}
			seen[m.key()] = true
			rcpts = append(rcpts, m)
		}
	}
}

// frameMailbox reads "<tag><mailbox>" in its canonical form.
func frameMailbox(line, tag string) (mailbox, bool) {
	v, ok := strings.CutPrefix(line, tag+"<")
	if !ok || !strings.HasSuffix(v, ">") {
		return mailbox{}, false
	}
	v = v[:len(v)-1]
	m, err := parseAddress(v)
	if err != nil || m.String() != v {
		return mailbox{}, false
	}
	return m, true
}
