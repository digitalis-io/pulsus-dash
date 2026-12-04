package email

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/textproto"
	"strconv"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// The SMTP client (§3.4): in-house, so that every reply is bounded and only its three-digit code
// is kept. It runs inside the worker's secrets.UseAll; the password exists only there.

// The limits of a reply: 4096 bytes in all, 1024 since the last line feed; the handshake cap;
// the cleanup budget.
const (
	maxReply       = 4096
	maxReplyLine   = 1024
	handshakeLimit = 5 * time.Second
	cleanupLimit   = time.Second
)

// The local reasons of a send the client stops itself (secrets.SMTPReply, code 0).
const (
	reasonStartTLS   secrets.ReceiverReason = "starttls_unavailable"
	reasonAuth       secrets.ReceiverReason = "auth_unavailable"
	reasonSize       secrets.ReceiverReason = "size_exceeded"
	reasonReplyLarge secrets.ReceiverReason = "reply_too_large"
)

var (
	// errReplyTooLarge is a reply over its bound: the connection is closed.
	errReplyTooLarge = errors.New("email: an SMTP reply is too large")
	// errMalformed is a reply line that is not "ddd", "ddd text" or "ddd-text" with one code.
	errMalformed = errors.New("email: a malformed SMTP reply")
	// errRelayUnbound is a password whose recorded relay identity is not the settings' (class
	// internal, nothing dialled).
	errRelayUnbound = errors.New("email: the password is not bound to this relay")
	// errNoSecret is an auth password missing inside the send (class internal).
	errNoSecret = errors.New("email: the SMTP password is missing")
)

// bounded counts the bytes read since the last write: a reply over maxReply bytes, or a line
// over maxReplyLine, closes the connection with errReplyTooLarge. It sits under the textproto
// reader, over the plaintext stream (the TLS connection after a handshake).
type bounded struct {
	c           net.Conn
	total, line int
	err         error
}

func (b *bounded) Read(p []byte) (int, error) {
	if b.err != nil {
		return 0, b.err
	}
	// Never read past the bound: one byte over is enough to know.
	if room := maxReply + 1 - b.total; len(p) > room {
		p = p[:room]
	}
	n, err := b.c.Read(p)
	for _, c := range p[:n] {
		b.total++
		b.line++
		if c == '\n' {
			b.line = 0
		}
		if b.total > maxReply || b.line > maxReplyLine {
			b.err = errReplyTooLarge
			_ = b.c.Close()
			return 0, b.err
		}
	}
	return n, err
}

func (b *bounded) Write(p []byte) (int, error) {
	b.total, b.line = 0, 0
	return b.c.Write(p)
}

func (b *bounded) Close() error { return b.c.Close() }

// session is one SMTP conversation.
type session struct {
	ctx  context.Context
	conn net.Conn // the current stream: the TCP connection, or TLS over it
	b    *bounded
	r    *bufio.Reader     // replies, over the bounded reader
	w    *textproto.Writer // commands and the dot-stuffed message
	ext  map[string]string // the EHLO keywords (upper case) and their parameters
	mail bool              // a mail transaction has begun (RSET on cleanup)
}

// wrap puts a new bounded reader, a reply reader and a command writer over c.
func (s *session) wrap(c net.Conn) {
	s.conn = c
	s.b = &bounded{c: c}
	s.r = bufio.NewReaderSize(s.b, maxReply+1)
	s.w = textproto.NewWriter(bufio.NewWriter(s.b))
}

// readLine reads one complete reply line, CRLF-terminated, and returns it without the CRLF. A
// line cut by the end of the connection is io.ErrUnexpectedEOF (an unknown outcome, retried),
// never a shorter reply; a line ending without CR is malformed.
func (s *session) readLine() (string, error) {
	l, err := s.r.ReadSlice('\n')
	// The bound first: a reader that hit it may still hand back a cut line.
	if s.b.err != nil {
		return "", s.b.err
	}
	if err != nil {
		if errors.Is(err, io.EOF) && len(l) > 0 {
			return "", io.ErrUnexpectedEOF
		}
		return "", err
	}
	if len(l) < 2 || l[len(l)-2] != '\r' {
		return "", errMalformed
	}
	return string(l[:len(l)-2]), nil
}

// read reads one reply and returns its code and its lines' texts after the code (EHLO parses
// them for keywords; every other caller drops them).
func (s *session) read() (int, []string, error) {
	code := 0
	var lines []string
	for {
		l, err := s.readLine()
		if err != nil {
			return 0, nil, err
		}
		if len(l) < 3 || (len(l) > 3 && l[3] != ' ' && l[3] != '-') {
			return 0, nil, errMalformed
		}
		n := 0
		for i := 0; i < 3; i++ {
			if l[i] < '0' || l[i] > '9' {
				return 0, nil, errMalformed
			}
			n = n*10 + int(l[i]-'0')
		}
		if n < 200 || n > 599 || (code != 0 && n != code) {
			return 0, nil, errMalformed
		}
		code = n
		if len(l) > 4 {
			lines = append(lines, l[4:])
		}
		if len(l) == 3 || l[3] == ' ' {
			return code, lines, nil
		}
	}
}

// do sends one command line and reads its reply.
func (s *session) do(cmd string) (int, []string, error) {
	if err := s.w.PrintfLine("%s", cmd); err != nil {
		return 0, nil, err
	}
	return s.read()
}

// afterHandshake is a test hook: it runs after a TLS handshake, before the send's deadline is
// restored.
var afterHandshake = func() {}

// cancelClosed is a test hook: it runs once the send's cancellation has closed the connection.
var cancelClosed = func() {}

// secretWritten is a test hook: it sees each credential buffer right after it was written.
var secretWritten = func([]byte) {}

// secretLine encodes v in base64 into one buffer with room for CRLF, writes that buffer straight
// to the connection (never through a buffer that outlives it), zeroes the whole buffer on every
// outcome, and reads the reply.
func (s *session) secretLine(v []byte) (int, error) {
	n := base64.StdEncoding.EncodedLen(len(v))
	line := make([]byte, n+2)
	defer clear(line)
	base64.StdEncoding.Encode(line[:n], v)
	line[n], line[n+1] = '\r', '\n'
	_, err := s.b.Write(line)
	secretWritten(line)
	if err != nil {
		return 0, err
	}
	code, _, err := s.read()
	return code, err
}

// ehlo records the extensions of an EHLO reply (its first line is the server's name).
func (s *session) ehlo(lines []string) {
	s.ext = map[string]string{}
	for i, l := range lines {
		if i == 0 {
			continue
		}
		k, v, _ := strings.Cut(l, " ")
		s.ext[strings.ToUpper(k)] = strings.ToUpper(v)
	}
}

func (s *session) has(k string) bool { _, ok := s.ext[k]; return ok }

// handshake runs a TLS handshake over the current stream under min(now + 5 s, the send's
// deadline), then restores the send's deadline.
func (s *session) handshake(cfg *tls.Config) error {
	tc := tls.Client(s.conn, cfg)
	limit := time.Now().Add(handshakeLimit)
	send, hasSend := s.ctx.Deadline()
	if hasSend && send.Before(limit) {
		limit = send
	}
	_ = s.conn.SetDeadline(limit)
	hctx, cancel := context.WithDeadline(s.ctx, limit)
	defer cancel()
	if err := tc.HandshakeContext(hctx); err != nil {
		return err
	}
	afterHandshake()
	if hasSend {
		_ = s.conn.SetDeadline(send)
	} else {
		_ = s.conn.SetDeadline(time.Time{})
	}
	s.wrap(tc)
	return nil
}

// stop ends a session that failed with a definitive reply (or a local stop): RSET when a mail
// transaction began, then QUIT, under their own 1 s budget, their errors ignored; the result is
// the first reply even when the send's context ends meanwhile.
func (s *session) stop(code int, reason secrets.ReceiverReason) error {
	_ = s.conn.SetDeadline(time.Now().Add(cleanupLimit))
	if s.mail {
		if _, _, err := s.do("RSET"); err != nil {
			return &secrets.SMTPReply{Code: code, Reason: reason}
		}
	}
	_, _, _ = s.do("QUIT")
	return &secrets.SMTPReply{Code: code, Reason: reason}
}

// lost is a failure without a definitive reply: a reply over its bound is the local
// reply_too_large; else the context's error when it ended (canceled for a drain, the deadline
// for a timeout), else the transport error as it is (classify reads its class).
func (s *session) lost(err error) error {
	if errors.Is(err, errReplyTooLarge) || errors.Is(s.b.err, errReplyTooLarge) {
		return &secrets.SMTPReply{Reason: reasonReplyLarge}
	}
	if cerr := s.ctx.Err(); cerr != nil {
		return cerr
	}
	return err
}

// Send sends the stored message once (§3.4): the envelope from its frame, the MIME suffix as
// DATA. The receipt's status is the first failing reply's code (none for a local stop), or the
// final 250; nothing of the reply text is kept.
func (n *Notifier) Send(ctx context.Context, _ *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	start := time.Now()
	from, rcpts, mime, err := parseFrame(dc.Body)
	if err != nil {
		return notify.Receipt{}, errBadFrame
	}
	c, err := n.configOf(dc.Settings)
	if err != nil {
		return notify.Receipt{}, err
	}
	code, err := n.deliver(ctx, dc, c, from, rcpts, mime)
	rc := notify.Receipt{Status: code, Latency: time.Since(start)}
	if code != 0 {
		rc.Resp = notify.ResponseMeta{ContentType: notify.ContentNone}
	}
	return rc, err
}

// deliver runs the session of §3.4 and returns the code the receipt keeps.
func (n *Notifier) deliver(ctx context.Context, dc *notify.DeliveryCtx, c *config, from mailbox, rcpts []mailbox, mime []byte) (int, error) {
	var tlsCfg *tls.Config
	if c.security != secNone {
		// The verification name is verifyName's, the same value the relay binding hashed.
		o := &egress.TLSOptions{ServerName: c.verify}
		if c.tls != nil {
			o.RootCAsPEM = []byte(c.tls.CACertPEM)
		}
		var err error
		if tlsCfg, err = dc.Egress.TLSConfig(c.host, o); err != nil {
			return 0, err
		}
	}
	var password []byte
	if c.auth != nil && !n.SecretsBound(dc.Settings) {
		// The password was set for another relay (an edit outside the API): never sent here.
		return 0, errRelayUnbound
	}
	if c.auth != nil {
		p, ok := dc.Secrets["auth.password"]
		if !ok {
			return 0, errNoSecret
		}
		password = p
	}
	conn, err := dc.Egress.Dial(ctx, egress.DialRequest{Org: dc.Org, Host: c.host, Port: c.port})
	if err != nil {
		return 0, err
	}
	defer func() { _ = conn.Close() }()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	// The context's end closes the connection: irreversible, so no later deadline (a handshake
	// restoring the send's) can revive a cancelled send.
	defer context.AfterFunc(ctx, func() {
		_ = conn.Close()
		cancelClosed()
	})()
	s := &session{ctx: ctx}
	s.wrap(conn)
	refuse := func(code int) (int, error) { return code, s.stop(code, "") }
	local := func(r secrets.ReceiverReason) (int, error) { return 0, s.stop(0, r) }

	if c.security == secTLS {
		if err := s.handshake(tlsCfg); err != nil {
			return 0, s.lost(err)
		}
	}
	code, _, err := s.read()
	if err != nil {
		return 0, s.lost(err)
	}
	if code != 220 {
		return refuse(code)
	}
	code, lines, err := s.do("EHLO " + c.helo)
	switch {
	case err != nil:
		return 0, s.lost(err)
	case code == 250:
		s.ehlo(lines)
	case (code == 500 || code == 502) && c.security == secNone && c.auth == nil:
		// A session that needs no extension (no STARTTLS, AUTH or SIZE check) falls back to HELO.
		if code, _, err = s.do("HELO " + c.helo); err != nil {
			return 0, s.lost(err)
		}
		if code != 250 {
			return refuse(code)
		}
		s.ext = map[string]string{}
	default:
		return refuse(code)
	}
	if c.security == secStartTLS {
		if !s.has("STARTTLS") {
			return local(reasonStartTLS)
		}
		if code, _, err = s.do("STARTTLS"); err != nil {
			return 0, s.lost(err)
		}
		if code != 220 {
			return refuse(code)
		}
		if err := s.handshake(tlsCfg); err != nil {
			return 0, s.lost(err)
		}
		if code, lines, err = s.do("EHLO " + c.helo); err != nil {
			return 0, s.lost(err)
		}
		if code != 250 {
			return refuse(code)
		}
		s.ehlo(lines)
	}
	if c.auth != nil {
		mechs := " " + s.ext["AUTH"] + " "
		switch {
		case strings.Contains(mechs, " PLAIN "):
			if code, _, err = s.do("AUTH PLAIN"); err != nil {
				return 0, s.lost(err)
			}
			if code != 334 {
				return refuse(code)
			}
			cred := make([]byte, 0, 2+len(c.auth.Username)+len(password))
			cred = append(append(append(append(cred, 0), c.auth.Username...), 0), password...)
			code, err = s.secretLine(cred)
			clear(cred)
			if err != nil {
				return 0, s.lost(err)
			}
		case strings.Contains(mechs, " LOGIN "):
			if code, _, err = s.do("AUTH LOGIN"); err != nil {
				return 0, s.lost(err)
			}
			for _, v := range [][]byte{[]byte(c.auth.Username), password} {
				if code != 334 {
					return refuse(code)
				}
				if code, err = s.secretLine(v); err != nil {
					return 0, s.lost(err)
				}
			}
		default:
			return local(reasonAuth)
		}
		if code != 235 {
			return refuse(code)
		}
	}
	if size, err := strconv.ParseInt(s.ext["SIZE"], 10, 64); err == nil && size > 0 && int64(len(mime)) > size {
		return local(reasonSize)
	}
	s.mail = true
	if code, _, err = s.do("MAIL FROM:<" + from.String() + ">"); err != nil {
		return 0, s.lost(err)
	}
	if code < 200 || code > 299 {
		return refuse(code)
	}
	for _, r := range rcpts {
		if code, _, err = s.do("RCPT TO:<" + r.String() + ">"); err != nil {
			return 0, s.lost(err)
		}
		if code < 200 || code > 299 {
			return refuse(code)
		}
	}
	if code, _, err = s.do("DATA"); err != nil {
		return 0, s.lost(err)
	}
	if code != 354 {
		return refuse(code)
	}
	dw := s.w.DotWriter()
	if _, err := dw.Write(mime); err != nil {
		return 0, s.lost(err)
	}
	if err := dw.Close(); err != nil {
		return 0, s.lost(err)
	}
	// A reply lost or cut after the terminator is a transport class: an unknown outcome, retried
	// with the same bytes (ADR-0074). Only a complete 250 is delivered.
	if code, _, err = s.read(); err != nil {
		return 0, s.lost(err)
	}
	if code != 250 {
		return refuse(code)
	}
	_ = conn.SetDeadline(time.Now().Add(cleanupLimit))
	_, _, _ = s.do("QUIT")
	return code, nil
}

var _ io.ReadWriteCloser = (*bounded)(nil)

// Update is Send: a sent message cannot be changed.
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}
