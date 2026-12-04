package email

import (
	"bufio"
	"bytes"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"html"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net/mail"
	"net/textproto"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

var update = flag.Bool("update", false, "rewrite the golden messages")

// nflogKey is a fixed nflog key: bytes first … first+31.
func nflogKey(first byte) [32]byte {
	var k [32]byte
	for i := range k {
		k[i] = first + byte(i)
	}
	return k
}

func baseSettings() map[string]any {
	return map[string]any{"host": "smtp.example.test", "from": "alerts@example.test", "to": []any{"ops@example.test"},
		"cc": []any{"lead@example.test"}}
}

func raw(t *testing.T, m map[string]any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

var fixedNow = time.Date(2026, 12, 3, 12, 0, 5, 0, time.UTC)

// deliveryCtx is a job's context: integration 0 of the notification whose nflog key is key.
func deliveryCtx(t *testing.T, settings map[string]any, key [32]byte, now time.Time) *notify.DeliveryCtx {
	return &notify.DeliveryCtx{IdemKey: notify.JobKey(key[:], 0), Integration: 0, Receiver: "SRE mail", Settings: raw(t, settings),
		PublicURL: "https://dash.example.test", Version: "1.0.0", Now: func() time.Time { return now }}
}

func firing(thread string) *notify.RenderedNotification {
	return &notify.RenderedNotification{Notification: notify.Notification{V: 1, Status: "firing", Thread: thread, MsgDomain: "dash.example.test",
		Alerts: []notify.Alert{{Status: "firing", Labels: map[string]string{"alertname": "HighLatency"}, Fingerprint: "0000000000000001"}}},
		Title: "● Firing (1): HighLatency · critical",
		Body:  "● HighLatency · critical\n  p99 latency above 500 ms\n  started 2026-12-03 12:00:00 UTC\n  Open in Alert Lens: https://dash.example.test/alerting/rules/high-latency?fp=0000000000000001\n.\n.next line\n",
		HTML:  `<h1 style="color:#D0342C">● Firing (1)</h1><table><tr><td>HighLatency</td><td>p99 latency above 500 ms</td></tr></table>`}
}

func resolved(thread string) *notify.RenderedNotification {
	n := firing(thread)
	n.Status, n.Alerts[0].Status = "resolved", "resolved"
	n.Title = "✓ Resolved: HighLatency"
	n.Body = "✓ HighLatency\n  p99 latency above 500 ms\n  resolved 2026-12-03 12:05:00 UTC\n"
	n.HTML = `<h1 style="color:#2EB67D">✓ Resolved</h1>`
	return n
}

func renderBody(t *testing.T, nt *Notifier, n *notify.RenderedNotification, dc *notify.DeliveryCtx) []byte {
	t.Helper()
	res, err := nt.Render(n, dc, redact.Default())
	if err != nil {
		t.Fatalf("Render: %v", err)
	}
	return res.Body
}

func newNotifier(t *testing.T) *Notifier {
	t.Helper()
	nt, err := New(Options{})
	if err != nil {
		t.Fatal(err)
	}
	return nt
}

// mimeOf is the message after the frame (the first empty line).
func mimeOf(t *testing.T, body []byte) []byte {
	t.Helper()
	i := bytes.Index(body, []byte("\r\n\r\n"))
	if i < 0 || !bytes.HasPrefix(body, []byte("PULSUS-ENVELOPE 1\r\n")) {
		t.Fatalf("no envelope frame: %.200q", body)
	}
	return body[i+4:]
}

// header returns the unfolded values of name in the message's header.
func header(t *testing.T, msg []byte, name string) []string {
	t.Helper()
	m, err := mail.ReadMessage(bytes.NewReader(msg))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	return m.Header[textproto.CanonicalMIMEHeaderKey(name)]
}

// TestEmailMessageGolden (contract:endpoints-v1, ALR-055, T16-038): the stored bodies equal the
// recorded goldens; the resolved message replies to the firing one's Message-ID; a render at
// another time keeps the Message-ID.
func TestEmailMessageGolden(t *testing.T) {
	nt := newNotifier(t)
	k1, k2 := nflogKey(0x01), nflogKey(0x21)
	thread := hex.EncodeToString(k1[:])
	bodies := map[string][]byte{
		"firing.eml":   renderBody(t, nt, firing(thread), deliveryCtx(t, baseSettings(), k1, fixedNow)),
		"resolved.eml": renderBody(t, nt, resolved(thread), deliveryCtx(t, baseSettings(), k2, fixedNow.Add(5*time.Minute))),
	}
	for name, got := range bodies {
		p := filepath.Join("testdata", name)
		if *update {
			if err := os.WriteFile(p, got, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		want, err := os.ReadFile(p) //nolint:gosec // the test's own golden file
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("%s:\n got %q\nwant %q", name, got, want)
		}
	}
	firingID := header(t, mimeOf(t, bodies["firing.eml"]), "Message-ID")
	k1Job := notify.JobKey(k1[:], 0)
	if len(firingID) != 1 || firingID[0] != "<"+hex.EncodeToString(k1Job[:])+"@dash.example.test>" {
		t.Errorf("firing Message-ID %v", firingID)
	}
	if v := header(t, mimeOf(t, bodies["firing.eml"]), "In-Reply-To"); v != nil {
		t.Errorf("the first message replies to %v", v)
	}
	for _, h := range []string{"In-Reply-To", "References"} {
		if v := header(t, mimeOf(t, bodies["resolved.eml"]), h); len(v) != 1 || v[0] != firingID[0] {
			t.Errorf("resolved %s = %v, want %v", h, v, firingID)
		}
	}
	again := renderBody(t, nt, firing(thread), deliveryCtx(t, baseSettings(), k1, fixedNow.Add(time.Hour)))
	if v := header(t, mimeOf(t, again), "Message-ID"); len(v) != 1 || v[0] != firingID[0] {
		t.Errorf("re-rendered Message-ID %v, want %v", v, firingID)
	}
	if bytes.Equal(again, bodies["firing.eml"]) {
		t.Error("a render at another time has the same Date")
	}
}

// checkLines reports a line that does not end in CRLF or is longer than 998 octets.
func checkLines(t *testing.T, name string, b []byte) {
	t.Helper()
	if !bytes.HasSuffix(b, []byte("\r\n")) {
		t.Errorf("%s does not end in CRLF", name)
	}
	for i, l := range bytes.SplitAfter(b, []byte("\n")) {
		if len(l) == 0 {
			continue
		}
		if !bytes.HasSuffix(l, []byte("\r\n")) || bytes.Count(l, []byte("\r")) != 1 {
			t.Errorf("%s line %d: bare CR or LF: %.80q", name, i, l)
		}
		if len(l)-2 > 998 {
			t.Errorf("%s line %d: %d octets", name, i, len(l)-2)
		}
	}
}

// headerNames are the header field names of msg in order (folded lines joined).
func headerNames(msg []byte) []string {
	var out []string
	r := bufio.NewReader(bytes.NewReader(msg))
	for {
		l, err := r.ReadString('\n')
		if err != nil || l == "\r\n" {
			return out
		}
		if l[0] == ' ' || l[0] == '\t' {
			continue
		}
		name, _, _ := strings.Cut(l, ":")
		out = append(out, name)
	}
}

// parts parses the MIME suffix: the decoded text/plain and text/html bodies (html "" when single).
func parts(t *testing.T, msg []byte) (text, htmlPart string) {
	t.Helper()
	m, err := mail.ReadMessage(bytes.NewReader(msg))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	mt, params, err := mime.ParseMediaType(m.Header.Get("Content-Type"))
	if err != nil {
		t.Fatalf("Content-Type: %v", err)
	}
	if mt == "text/plain" {
		if m.Header.Get("Content-Transfer-Encoding") != "quoted-printable" {
			t.Errorf("single part transfer encoding %q", m.Header.Get("Content-Transfer-Encoding"))
		}
		b, err := io.ReadAll(qpReader(m.Body))
		if err != nil {
			t.Fatal(err)
		}
		return string(b), ""
	}
	if mt != "multipart/alternative" || !strings.HasPrefix(params["boundary"], "=_pulsus_") {
		t.Fatalf("Content-Type %s %v", mt, params)
	}
	mr := multipart.NewReader(m.Body, params["boundary"])
	for i := 0; ; i++ {
		p, err := mr.NextPart()
		if err == io.EOF {
			if i != 2 {
				t.Errorf("%d parts, want 2", i)
			}
			return text, htmlPart
		}
		if err != nil {
			t.Fatalf("part %d: %v", i, err)
		}
		b, err := io.ReadAll(p)
		if err != nil {
			t.Fatalf("part %d: %v", i, err)
		}
		switch ct := p.Header.Get("Content-Type"); ct {
		case "text/plain; charset=utf-8":
			text = string(b)
		case "text/html; charset=utf-8":
			htmlPart = string(b)
		default:
			t.Errorf("part %d: Content-Type %q", i, ct)
		}
	}
}

// TestEmailContract (ALR-055): the MIME suffix of every message parses, each header appears
// once, every line is CRLF-ended and at most 998 octets, and the parts decode to the rendered
// text and the HTML document; an empty HTML fragment gives one text/plain part, an empty title
// the fallback subject.
func TestEmailContract(t *testing.T) {
	nt := newNotifier(t)
	k1 := nflogKey(0x01)
	big := firing(hex.EncodeToString(k1[:]))
	var text, rows strings.Builder
	for i := range 1000 {
		fmt.Fprintf(&text, "● alert %d · p99 latency above 500 ms · https://dash.example.test/alerting/rules/r?fp=%016x\n", i, i)
		fmt.Fprintf(&rows, `<tr><td>alert %d</td><td>p99 latency above 500 ms &amp; more</td></tr>`, i)
	}
	big.Body, big.HTML = text.String(), "<table>"+rows.String()+"</table>"
	noHTML := firing("")
	noHTML.HTML, noHTML.Title = "", "  "
	cases := map[string]*notify.RenderedNotification{"firing": firing(hex.EncodeToString(k1[:])), "resolved": resolved(""), "1000 alerts": big,
		"no html": noHTML}
	for name, n := range cases {
		body := renderBody(t, nt, n, deliveryCtx(t, baseSettings(), k1, fixedNow))
		checkLines(t, name, body)
		msg := mimeOf(t, body)
		seen := map[string]int{}
		for _, h := range headerNames(msg) {
			seen[strings.ToLower(h)]++
		}
		for h, c := range seen {
			if c != 1 {
				t.Errorf("%s: header %s appears %d times", name, h, c)
			}
		}
		gotText, gotHTML := parts(t, msg)
		if want := strings.ReplaceAll(n.Body, "\n", "\r\n"); gotText != want {
			t.Errorf("%s: text part differs (%d vs %d bytes)", name, len(gotText), len(want))
		}
		title := strings.TrimSpace(n.Title)
		if title == "" {
			title = "Alert notification"
		}
		wantHTML := ""
		if n.HTML != "" {
			wantHTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>` + html.EscapeString(title) + `</title></head><body>` + n.HTML + `</body></html>`
		}
		if gotHTML != wantHTML {
			t.Errorf("%s: html part differs:\n got %.200q\nwant %.200q", name, gotHTML, wantHTML)
		}
		subj := header(t, msg, "Subject")
		if len(subj) != 1 {
			t.Fatalf("%s: Subject %v", name, subj)
		}
		dec, err := new(mime.WordDecoder).DecodeHeader(subj[0])
		if err != nil || dec != title {
			t.Errorf("%s: Subject decodes to %q (%v), want %q", name, dec, err, title)
		}
	}
}

// TestEmailFieldsClosed (T16-019): every frame line, header and part of a message with every
// setting and field set is on one closed list: Applied (the template engine's finished, redacted
// outputs: the Subject, the text part, the HTML fragment and the document's <title>) or Exempt
// (exemptMailboxAddresses: the frame's mailboxes and the From, To and Cc addr-specs; the Date, the
// ids, the MIME headers, the boundary and the HTML shell). An unlisted header fails.
func TestEmailFieldsClosed(t *testing.T) {
	nt := newNotifier(t)
	s := baseSettings()
	s["port"], s["security"], s["helo"] = 2525, "tls", "relay-helo.example.test"
	s["from"] = "Pager Robot <alerts@example.test>"
	s["auth"] = map[string]any{"username": "relay-user-name", "password": map[string]any{"ref": "01890000-0000-7000-8000-0000000000ab"}}
	s["tls"] = map[string]any{"serverName": "relay-name.example.test"}
	k1, k2 := nflogKey(0x01), nflogKey(0x21)
	n := resolved(hex.EncodeToString(k1[:]))
	body := renderBody(t, nt, n, deliveryCtx(t, s, k2, fixedNow))
	for _, never := range []string{"Pager Robot", "relay-helo", "relay-user-name", "relay-name", "2525", "SRE mail"} {
		if bytes.Contains(body, []byte(never)) {
			t.Errorf("the message carries %q", never)
		}
	}
	if bad := unlisted(t, body, n); len(bad) != 0 {
		t.Errorf("unlisted: %v", bad)
	}
	i := bytes.Index(body, []byte("MIME-Version:"))
	extra := append(append(append([]byte{}, body[:i]...), "X-Extra: 1\r\n"...), body[i:]...)
	if bad := unlisted(t, extra, n); len(bad) != 1 || bad[0] != "header X-Extra" {
		t.Errorf("an unlisted header: %v, want [header X-Extra]", bad)
	}
	// An unlisted header inside a part (tenant text riding along a part that decodes the same).
	j := bytes.Index(body, []byte("Content-Type: text/plain; charset=utf-8\r\n"))
	inPart := append(append(append([]byte{}, body[:j]...), "X-Part: tenant text\r\n"...), body[j:]...)
	if bad := unlisted(t, inPart, n); len(bad) != 1 || bad[0] != "part header X-Part" {
		t.Errorf("an unlisted part header: %v, want [part header X-Part]", bad)
	}
}

// unlisted walks the stored body and returns what is on no closed list.
func unlisted(t *testing.T, body []byte, n *notify.RenderedNotification) []string {
	t.Helper()
	exemptMailboxAddresses := map[string]bool{"From": true, "To": true, "Cc": true}
	exemptHeaders := map[string]bool{"Date": true, "Message-ID": true, "In-Reply-To": true, "References": true, "MIME-Version": true,
		"Auto-Submitted": true, "X-Auto-Response-Suppress": true, "Content-Type": true, "Content-Transfer-Encoding": true}
	applied := map[string]bool{"Subject": true}
	var out []string
	frame, _, _ := bytes.Cut(body, []byte("\r\n\r\n"))
	for i, l := range strings.Split(string(frame), "\r\n") {
		switch {
		case i == 0 && l == "PULSUS-ENVELOPE 1":
		case strings.HasPrefix(l, "F <"), strings.HasPrefix(l, "R <"): // exemptMailboxAddresses
			m := strings.TrimSuffix(l[3:], ">")
			if strings.ContainsAny(m, " \"<") && !strings.HasPrefix(m, `"`) {
				out = append(out, "frame "+l)
			}
		default:
			out = append(out, "frame "+l)
		}
	}
	msg := mimeOf(t, body)
	for _, h := range headerNames(msg) {
		switch {
		case exemptMailboxAddresses[h]:
			for _, v := range header(t, msg, h) {
				for _, a := range strings.Split(v, ",") {
					if strings.ContainsAny(strings.TrimSpace(a), " <") {
						out = append(out, "a display name in "+h)
					}
				}
			}
		case exemptHeaders[h], applied[h]:
		default:
			out = append(out, "header "+h)
		}
	}
	// Each part's raw headers, before any transfer decoding, are on the closed list too.
	partHeaders := map[string]bool{"Content-Type": true, "Content-Transfer-Encoding": true}
	if m, err := mail.ReadMessage(bytes.NewReader(msg)); err == nil {
		if _, params, err := mime.ParseMediaType(m.Header.Get("Content-Type")); err == nil && params["boundary"] != "" {
			raw, _ := io.ReadAll(m.Body)
			for i, part := range bytes.Split(raw, []byte("--"+params["boundary"])) {
				if i == 0 || bytes.HasPrefix(part, []byte("--")) {
					continue
				}
				head, _, _ := bytes.Cut(bytes.TrimPrefix(part, []byte("\r\n")), []byte("\r\n\r\n"))
				for _, h := range headerNames(append(head, "\r\n\r\n"...)) {
					if !partHeaders[h] {
						out = append(out, "part header "+h)
					}
				}
			}
		}
	}
	text, htmlPart := parts(t, msg)
	if text != strings.ReplaceAll(n.Body, "\n", "\r\n") {
		out = append(out, "the text part is not the rendered text")
	}
	shell := `<!DOCTYPE html><html><head><meta charset="utf-8"><title>` + html.EscapeString(n.Title) + `</title></head><body>` + n.HTML + `</body></html>`
	if htmlPart != shell {
		out = append(out, "the HTML part is not the shell around the fragment")
	}
	return out
}

// TestEmailDisplayNameDropped (T16-019): a display name is accepted in the settings and never
// sent: not in From, not anywhere in the message, whatever the policy.
func TestEmailDisplayNameDropped(t *testing.T) {
	nt := newNotifier(t)
	s := baseSettings()
	s["from"] = "Secret Team <a@example.test>"
	s["to"] = []any{"Secret Team <ops@example.test>"}
	if err := nt.Validate(raw(t, s)); err != nil {
		t.Fatalf("Validate: %v", err)
	}
	k1 := nflogKey(0x01)
	n := firing("")
	res, err := nt.Render(n, deliveryCtx(t, s, k1, fixedNow), protect{"Secret Team"})
	if err != nil {
		t.Fatal(err)
	}
	if v := header(t, mimeOf(t, res.Body), "From"); len(v) != 1 || v[0] != "a@example.test" {
		t.Errorf("From %v, want a@example.test", v)
	}
	if bytes.Contains(res.Body, []byte("Secret Team")) {
		t.Errorf("the display name is in the message")
	}
}

// protect masks one value wherever it occurs.
type protect struct{ v string }

func (p protect) Apply(_, v string) (string, error) {
	return strings.ReplaceAll(v, p.v, "[redacted]"), nil
}

// TestMailboxAndDomain (R2-1, R2-3): a mailbox is written as an RFC 5321 addr-spec (a local part
// that is not a dot-atom is quoted) and reparses to itself; the Message-ID domain is the public
// URL's host name in ASCII, or pulsus.invalid for an IP literal.
func TestMailboxAndDomain(t *testing.T) {
	for in, want := range map[string]string{`"a,b"@example.test`: `"a,b"@example.test`, `"x\"y"@example.test`: `"x\"y"@example.test`,
		"a.b@example.test": "a.b@example.test", "Ops@EXAMPLE.test": "Ops@example.test"} {
		m, err := parseAddress(in)
		if err != nil {
			t.Errorf("%s: %v", in, err)
			continue
		}
		if m.String() != want {
			t.Errorf("%s: %q, want %q", in, m.String(), want)
		}
		again, err := parseAddress(m.String())
		if err != nil || again != m {
			t.Errorf("%s: reparses to %+v, %v", in, again, err)
		}
	}
	for u, want := range map[string]string{"https://dash.example.test:8443/": "dash.example.test", "https://[2001:db8::1]/": "pulsus.invalid",
		"https://bücher.example.test/": "xn--bcher-kva.example.test", "https://192.0.2.7/": "pulsus.invalid", "": "pulsus.invalid",
		"https://DASH.Example.TEST./x": "dash.example.test"} {
		if got := MsgDomain(u); got != want {
			t.Errorf("MsgDomain(%q) = %q, want %q", u, got, want)
		}
	}
}

// TestSubjectEncoding (R2-4): a title with non-ASCII, "=?" or a control character is written
// whole as encoded words of at most 75 octets, folded; decoding the unfolded header gives the
// title back; a plain title is written as is.
func TestSubjectEncoding(t *testing.T) {
	nt := newNotifier(t)
	titles := []string{"=?utf-8?q?x?=", "● Firing", strings.Repeat("漢", 250), "plain", "tab\there"}
	for _, title := range titles {
		n := firing("")
		n.Title = title
		msg := mimeOf(t, renderBody(t, nt, n, deliveryCtx(t, baseSettings(), nflogKey(1), fixedNow)))
		subj := header(t, msg, "Subject")
		if len(subj) != 1 {
			t.Fatalf("%q: Subject %v", title, subj)
		}
		dec, err := new(mime.WordDecoder).DecodeHeader(subj[0])
		if err != nil || dec != title {
			t.Errorf("%.20q: decodes to %.40q (%v)", title, dec, err)
		}
		if title == "plain" && subj[0] != "plain" {
			t.Errorf("plain: %q", subj[0])
		}
		if title != "plain" && !strings.HasPrefix(subj[0], "=?utf-8?q?") {
			t.Errorf("%.20q: not encoded: %.60q", title, subj[0])
		}
		for _, w := range strings.Fields(subj[0]) {
			if strings.HasPrefix(w, "=?") && len(w) > 75 {
				t.Errorf("%.20q: an encoded word of %d octets", title, len(w))
			}
		}
		i := bytes.Index(msg, []byte("Subject:"))
		for _, l := range bytes.Split(msg[i:], []byte("\r\n")) {
			if len(l) > 0 && l[0] != ' ' && !bytes.HasPrefix(l, []byte("Subject:")) {
				break
			}
			if len(l) > 78 {
				t.Errorf("%.20q: a Subject line of %d octets", title, len(l))
			}
		}
	}
}

func qpReader(r io.Reader) io.Reader { return quotedprintable.NewReader(r) }
