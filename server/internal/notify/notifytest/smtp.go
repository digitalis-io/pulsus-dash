// SMTPServer is a scripted SMTP relay for the email integration's tests (#574). Unlike the rest
// of the package it builds without the itest tag, so unit tests use it too.

package notifytest

import (
	"bufio"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

// SMTPMode is how the server speaks TLS.
type SMTPMode int

// The modes.
const (
	SMTPPlain       SMTPMode = iota // no TLS (STARTTLS is not advertised)
	SMTPStartTLS                    // STARTTLS advertised before TLS
	SMTPImplicitTLS                 // TLS from the first byte
)

// SMTPName is the server certificate's DNS name (it also holds the IP 127.0.0.1).
const SMTPName = "smtp.example.test"

// SMTPStep overrides the server's answer at one point of a session. Reply is the raw reply
// without its final CRLF ("" = the default answer); Stall waits before answering; Drop closes the
// connection instead; Chunk writes the reply in pieces of that many bytes, 10 ms apart; Cut writes
// Reply exactly as given (no CRLF added) and then closes the connection.
type SMTPStep struct {
	Reply string
	Stall time.Duration
	Drop  bool
	Chunk int
	Cut   bool
}

// SMTPSession is what one connection did: every line received (commands, the AUTH responses
// after 334, and "<TLS>" when TLS started), each DATA payload unstuffed and without its
// terminator, and whether the server saw the connection close.
type SMTPSession struct {
	Lines  []string
	Data   [][]byte
	Closed bool
}

// Commands are the session's command verbs and arguments, without the AUTH responses.
func (s SMTPSession) Commands() []string {
	var out []string
	for _, l := range s.Lines {
		if !strings.HasPrefix(l, "auth-response ") {
			out = append(out, l)
		}
	}
	return out
}

// SMTPOptions configure the server. Ext are the EHLO extensions (nil: SIZE 10485760, 8BITMIME
// and AUTH PLAIN LOGIN; STARTTLS is added before TLS in SMTPStartTLS mode). On, when set, is
// asked at each point of a session: conn counts connections from 1; at is GREETING, HANDSHAKE
// (before a TLS handshake), EHLO, HELO, STARTTLS, AUTH, AUTH-RESPONSE, MAIL, RCPT, DATA, DOT
// (after the terminator), RSET, NOOP or QUIT. MaxLine refuses longer command lines (default 512
// octets with the CRLF) with 500; AUTH responses are not command lines.
type SMTPOptions struct {
	Mode SMTPMode
	// MaxTLS, when set, is the highest TLS version the server offers (and its lowest is TLS 1.0).
	MaxTLS uint16
	// CertDNS and CertIPs, when either is set, are the server certificate's only subject
	// alternative names (default: SMTPName and 127.0.0.1).
	CertDNS []string
	CertIPs []net.IP
	Ext     []string
	On      func(conn int, at string) SMTPStep
	MaxLine int
}

// SMTPServer is a running fake relay on 127.0.0.1.
type SMTPServer struct {
	Host  string // 127.0.0.1
	Port  uint16
	CAPEM string // the PEM of the CA that signed the server certificate

	o    SMTPOptions
	ln   net.Listener
	cert tls.Certificate
	mu   sync.Mutex
	sess []*SMTPSession
	wg   sync.WaitGroup
}

// NewSMTPServer starts a fake relay, closed at the test's end.
func NewSMTPServer(t testing.TB, o SMTPOptions) *SMTPServer {
	t.Helper()
	if o.MaxLine == 0 {
		o.MaxLine = 512
	}
	dns, ips := o.CertDNS, o.CertIPs
	if dns == nil && ips == nil {
		dns, ips = []string{SMTPName}, []net.IP{net.IPv4(127, 0, 0, 1)}
	}
	cert, caPEM, err := smtpCert(dns, ips)
	if err != nil {
		t.Fatalf("smtp certificate: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &SMTPServer{Host: "127.0.0.1", Port: uint16(ln.Addr().(*net.TCPAddr).Port), CAPEM: caPEM, o: o, ln: ln, cert: cert} //nolint:gosec // a listener port
	s.wg.Add(1)
	go s.accept()
	t.Cleanup(func() {
		_ = ln.Close()
		s.wg.Wait()
	})
	return s
}

// Conns is the number of connections accepted so far.
func (s *SMTPServer) Conns() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.sess)
}

// Sessions returns a copy of every session so far.
func (s *SMTPServer) Sessions() []SMTPSession {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]SMTPSession, 0, len(s.sess))
	for _, x := range s.sess {
		c := *x
		c.Lines = append([]string(nil), x.Lines...)
		c.Data = append([][]byte(nil), x.Data...)
		out = append(out, c)
	}
	return out
}

// Data returns every DATA payload of every session, in order.
func (s *SMTPServer) Data() [][]byte {
	var out [][]byte
	for _, x := range s.Sessions() {
		out = append(out, x.Data...)
	}
	return out
}

// WaitData waits up to within for at least n DATA payloads and returns them.
func (s *SMTPServer) WaitData(t testing.TB, n int, within time.Duration) [][]byte {
	t.Helper()
	deadline := time.Now().Add(within)
	for len(s.Data()) < n {
		if time.Now().After(deadline) {
			t.Fatalf("smtp: %d messages after %v, want %d", len(s.Data()), within, n)
		}
		time.Sleep(20 * time.Millisecond)
	}
	return s.Data()
}

func (s *SMTPServer) accept() {
	defer s.wg.Done()
	for {
		c, err := s.ln.Accept()
		if err != nil {
			return
		}
		s.mu.Lock()
		sess := &SMTPSession{}
		s.sess = append(s.sess, sess)
		n := len(s.sess)
		s.mu.Unlock()
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			s.serve(c, n, sess)
		}()
	}
}

// conn is one session's connection state.
type smtpConn struct {
	s    *SMTPServer
	n    int
	sess *SMTPSession
	c    net.Conn
	r    *bufio.Reader
	tls  bool
}

// record runs f under the server's lock (sessions are read concurrently).
func (s *SMTPServer) record(f func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f()
}

// step is the override at a point, or the zero step.
func (x *smtpConn) step(at string) SMTPStep {
	if x.s.o.On == nil {
		return SMTPStep{}
	}
	return x.s.o.On(x.n, at)
}

// reply answers at a point: the override's reply or def. It reports false when the session ends.
func (x *smtpConn) reply(at, def string) bool { return x.replyWith(x.step(at), def) }

// replyWith answers with st's reply or def.
func (x *smtpConn) replyWith(st SMTPStep, def string) bool {
	if st.Stall > 0 {
		time.Sleep(st.Stall)
	}
	if st.Drop {
		return false
	}
	r := def
	if st.Reply != "" {
		r = st.Reply
	}
	if st.Cut {
		_, _ = x.c.Write([]byte(r))
		return false
	}
	b := []byte(r + "\r\n")
	if st.Chunk > 0 {
		for len(b) > 0 {
			k := min(st.Chunk, len(b))
			if _, err := x.c.Write(b[:k]); err != nil {
				return false
			}
			b = b[k:]
			time.Sleep(10 * time.Millisecond)
		}
		return true
	}
	_, err := x.c.Write(b)
	return err == nil
}

func (x *smtpConn) startTLS() bool {
	st := x.step("HANDSHAKE")
	if st.Stall > 0 {
		time.Sleep(st.Stall)
	}
	if st.Drop {
		return false
	}
	cfg := &tls.Config{Certificates: []tls.Certificate{x.s.cert}, MinVersion: tls.VersionTLS12}
	if x.s.o.MaxTLS != 0 {
		cfg.MinVersion, cfg.MaxVersion = tls.VersionTLS10, x.s.o.MaxTLS //nolint:gosec // a test relay that offers only old versions
	}
	tc := tls.Server(x.c, cfg)
	_ = tc.SetDeadline(time.Now().Add(10 * time.Second))
	if err := tc.Handshake(); err != nil {
		return false
	}
	_ = tc.SetDeadline(time.Time{})
	x.c, x.r, x.tls = tc, bufio.NewReader(tc), true
	x.s.record(func() { x.sess.Lines = append(x.sess.Lines, "<TLS>") })
	return true
}

func (x *smtpConn) ehlo() string {
	ext := x.s.o.Ext
	if ext == nil {
		ext = []string{"SIZE 10485760", "8BITMIME", "AUTH PLAIN LOGIN"}
	}
	if x.s.o.Mode == SMTPStartTLS && !x.tls {
		ext = append(append([]string(nil), ext...), "STARTTLS")
	}
	lines := append([]string{SMTPName}, ext...)
	var b strings.Builder
	for i, l := range lines {
		sep := "-"
		if i == len(lines)-1 {
			sep = " "
		}
		if i > 0 {
			b.WriteString("\r\n")
		}
		b.WriteString("250" + sep + l)
	}
	return b.String()
}

// line reads one line without its CRLF.
func (x *smtpConn) line() (string, bool) {
	_ = x.c.SetReadDeadline(time.Now().Add(30 * time.Second))
	l, err := x.r.ReadString('\n')
	if err != nil {
		return "", false
	}
	return strings.TrimSuffix(strings.TrimSuffix(l, "\n"), "\r"), true
}

func (s *SMTPServer) serve(c net.Conn, n int, sess *SMTPSession) {
	x := &smtpConn{s: s, n: n, sess: sess, c: c, r: bufio.NewReader(c)}
	defer func() {
		_ = x.c.Close()
		s.record(func() { sess.Closed = true })
	}()
	if s.o.Mode == SMTPImplicitTLS && !x.startTLS() {
		return
	}
	if !x.reply("GREETING", "220 "+SMTPName+" ESMTP ready") {
		return
	}
	for {
		l, ok := x.line()
		if !ok {
			return
		}
		s.record(func() { sess.Lines = append(sess.Lines, l) })
		if len(l)+2 > s.o.MaxLine {
			if !x.reply("LONG", "500 5.5.2 line too long") {
				return
			}
			continue
		}
		verb, arg, _ := strings.Cut(l, " ")
		verb = strings.ToUpper(verb)
		if strings.HasPrefix(strings.ToUpper(l), "MAIL FROM:") {
			verb = "MAIL"
		} else if strings.HasPrefix(strings.ToUpper(l), "RCPT TO:") {
			verb = "RCPT"
		}
		switch verb {
		case "EHLO":
			ok = x.reply("EHLO", x.ehlo())
		case "HELO":
			ok = x.reply("HELO", "250 "+SMTPName)
		case "STARTTLS":
			if s.o.Mode != SMTPStartTLS || x.tls {
				ok = x.reply("STARTTLS", "502 5.5.1 not supported")
				break
			}
			st := x.step("STARTTLS")
			ok = x.replyWith(st, "220 2.0.0 ready")
			if ok && (st.Reply == "" || strings.HasPrefix(st.Reply, "220")) {
				ok = x.startTLS()
			}
		case "AUTH":
			ok = x.auth(arg)
		case "MAIL", "RCPT", "RSET", "NOOP":
			ok = x.reply(verb, "250 2.1.0 ok")
		case "DATA":
			st := x.step("DATA")
			ok = x.replyWith(st, "354 go ahead")
			if ok && (st.Reply == "" || strings.HasPrefix(st.Reply, "354")) {
				ok = x.data()
			}
		case "QUIT":
			_ = x.reply("QUIT", "221 2.0.0 bye")
			return
		default:
			ok = x.reply("UNKNOWN", "502 5.5.2 unknown command")
		}
		if !ok {
			return
		}
	}
}

// auth runs AUTH PLAIN or LOGIN: the responses after 334 are recorded as "auth-response <line>".
func (x *smtpConn) auth(arg string) bool {
	mech, initial, _ := strings.Cut(arg, " ")
	steps := 0
	switch strings.ToUpper(mech) {
	case "PLAIN":
		steps = 1
		if initial != "" {
			steps = 0
		}
	case "LOGIN":
		steps = 2
	default:
		return x.reply("AUTH", "504 5.5.4 unrecognised mechanism")
	}
	prompts := []string{"334 ", "334 "}
	if strings.EqualFold(mech, "LOGIN") {
		prompts = []string{"334 VXNlcm5hbWU6", "334 UGFzc3dvcmQ6"}
	}
	for i, prompt := range prompts[:steps] {
		if i == 0 {
			st := x.step("AUTH")
			if st.Reply != "" && !strings.HasPrefix(st.Reply, "334") {
				return x.replyWith(st, "")
			}
			if !x.replyWith(st, prompt) {
				return false
			}
		} else if _, err := x.c.Write([]byte(prompt + "\r\n")); err != nil {
			return false
		}
		l, ok := x.line()
		if !ok {
			return false
		}
		x.s.record(func() { x.sess.Lines = append(x.sess.Lines, "auth-response "+l) })
	}
	return x.reply("AUTH-RESPONSE", "235 2.7.0 authenticated")
}

// data reads the message up to the terminator, unstuffed, and answers DOT.
func (x *smtpConn) data() bool {
	var b strings.Builder
	for {
		_ = x.c.SetReadDeadline(time.Now().Add(30 * time.Second))
		l, err := x.r.ReadString('\n')
		if err != nil {
			return false
		}
		if l == ".\r\n" {
			break
		}
		l = strings.TrimPrefix(l, ".")
		b.WriteString(l)
	}
	x.s.record(func() { x.sess.Data = append(x.sess.Data, []byte(b.String())) })
	return x.reply("DOT", "250 2.0.0 queued")
}

// smtpCert makes a CA and a server certificate for the names and addresses given.
func smtpCert(dns []string, ips []net.IP) (tls.Certificate, string, error) {
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, "", err
	}
	now := time.Now()
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "notifytest CA"}, NotBefore: now.Add(-time.Hour),
		NotAfter: now.Add(24 * time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	caDER, err := x509.CreateCertificate(rand.Reader, ca, ca, &caKey.PublicKey, caKey)
	if err != nil {
		return tls.Certificate{}, "", err
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		return tls.Certificate{}, "", err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, "", err
	}
	leaf := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: SMTPName}, NotBefore: now.Add(-time.Hour),
		NotAfter: now.Add(24 * time.Hour), DNSNames: dns, IPAddresses: ips,
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, leaf, caCert, &key.PublicKey, caKey)
	if err != nil {
		return tls.Certificate{}, "", err
	}
	caPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}))
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, caPEM, nil
}
