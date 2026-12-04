package email

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// resolver maps the fake relay's name to loopback.
type resolver struct{}

func (resolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	if host == notifytest.SMTPName {
		return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
	}
	return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
}

var testOrg = core.OrgID{0x01, 0x89}

// relaySettings are settings for srv: security, its CA, and the base addresses.
func relaySettings(srv *notifytest.SMTPServer, security string) map[string]any {
	s := baseSettings()
	s["host"], s["port"], s["security"] = notifytest.SMTPName, int(srv.Port), security
	if security != "none" {
		s["tls"] = map[string]any{"caCertPem": srv.CAPEM}
	}
	return s
}

// lax accepts security none.
func lax(t *testing.T) *Notifier {
	t.Helper()
	nt, err := New(Options{AllowPlainSMTP: true})
	if err != nil {
		t.Fatal(err)
	}
	return nt
}

// send renders n for settings (as the worker stores it) and sends the stored body once; it
// returns the receipt and the error as UseAll classifies it.
func send(t *testing.T, nt *Notifier, settings map[string]any, n *notify.RenderedNotification, body []byte) (notify.Receipt, error, error) {
	t.Helper()
	dc := deliveryCtx(t, settings, nflogKey(1), fixedNow)
	if body == nil {
		body = renderBody(t, nt, n, dc)
	}
	dc.Body, dc.Org, dc.Timeout = body, testOrg, 10*time.Second
	dc.Egress = egress.New(egress.Policy{Mode: egress.ModeOpen, Exceptions: map[core.OrgID][]netip.Prefix{testOrg: {netip.MustParsePrefix("127.0.0.0/8")}}},
		egress.Options{Resolver: resolver{}})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var rc notify.Receipt
	var raw error
	err := secrets.UseAll(nil, func([][]byte) error {
		var err error
		rc, err = nt.Send(ctx, &notify.RenderedNotification{}, dc)
		raw = err
		return err
	})
	return rc, raw, err
}

// smtpReply returns err's SMTP reply.
func smtpReply(t *testing.T, err error) secrets.SMTPReply {
	t.Helper()
	var r *secrets.SMTPReply
	if !errors.As(err, &r) {
		t.Fatalf("error %v (%T), want an SMTP reply", err, err)
	}
	return *r
}

// perConn counts calls of at per connection.
type perConn struct {
	mu sync.Mutex
	n  map[[2]any]int
}

func (p *perConn) next(conn int, at string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.n == nil {
		p.n = map[[2]any]int{}
	}
	p.n[[2]any{conn, at}]++
	return p.n[[2]any{conn, at}]
}

// waitClosed waits for the server to see every session closed.
func waitClosed(t *testing.T, srv *notifytest.SMTPServer) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		open := 0
		for _, s := range srv.Sessions() {
			if !s.Closed {
				open++
			}
		}
		if open == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d sessions still open", open)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// TestSMTPBounded (T18-030): a reply over 4096 bytes, or a line over 1024, closes the connection
// with the local reason reply_too_large, before and after STARTTLS; no receiver byte is kept.
func TestSMTPBounded(t *testing.T) {
	long := strings.Repeat("x", 4996)
	many := strings.Repeat("250-x\r\n", 750) + "250 x"
	cases := []struct {
		name     string
		mode     notifytest.SMTPMode
		security string
		on       func(p *perConn) func(int, string) notifytest.SMTPStep
	}{
		{"5000-byte greeting", notifytest.SMTPPlain, "none", func(*perConn) func(int, string) notifytest.SMTPStep {
			return func(_ int, at string) notifytest.SMTPStep {
				if at == "GREETING" {
					return notifytest.SMTPStep{Reply: "220 " + long}
				}
				return notifytest.SMTPStep{}
			}
		}},
		{"5 KiB EHLO", notifytest.SMTPPlain, "none", func(*perConn) func(int, string) notifytest.SMTPStep {
			return func(_ int, at string) notifytest.SMTPStep {
				if at == "EHLO" {
					return notifytest.SMTPStep{Reply: many}
				}
				return notifytest.SMTPStep{}
			}
		}},
		{"5 KiB EHLO after STARTTLS", notifytest.SMTPStartTLS, "starttls", func(p *perConn) func(int, string) notifytest.SMTPStep {
			return func(conn int, at string) notifytest.SMTPStep {
				if at == "EHLO" && p.next(conn, at) == 2 {
					return notifytest.SMTPStep{Reply: many}
				}
				return notifytest.SMTPStep{}
			}
		}},
		{"1500-byte line in 1 KiB chunks", notifytest.SMTPPlain, "none", func(*perConn) func(int, string) notifytest.SMTPStep {
			return func(_ int, at string) notifytest.SMTPStep {
				if at == "GREETING" {
					return notifytest.SMTPStep{Reply: "220 " + strings.Repeat("x", 1496), Chunk: 1024}
				}
				return notifytest.SMTPStep{}
			}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: tc.mode, On: tc.on(&perConn{})})
			_, raw, err := send(t, lax(t), relaySettings(srv, tc.security), firing(""), nil)
			if r := smtpReply(t, err); r.Code != 0 || r.Reason != "reply_too_large" {
				t.Errorf("reply %+v, want {0 reply_too_large}", r)
			}
			if strings.Contains(raw.Error(), "xxxx") || strings.Contains(err.Error(), "xxxx") {
				t.Errorf("the error carries receiver bytes: %q", raw.Error())
			}
			waitClosed(t, srv)
			for _, s := range srv.Sessions() {
				for _, l := range s.Commands() {
					if strings.HasPrefix(l, "MAIL") {
						t.Errorf("MAIL sent after a reply too large")
					}
				}
			}
		})
	}
}

// TestSMTPReplies (T16-014): a 454 to STARTTLS is a retryable reply; a 550 to RCPT wins over a
// stalled cleanup, which takes at most 1 s; a bare SIZE or SIZE 0 is no limit; a message over
// the advertised SIZE is not sent.
func TestSMTPReplies(t *testing.T) {
	t.Run("STARTTLS 454", func(t *testing.T) {
		srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPStartTLS, On: func(_ int, at string) notifytest.SMTPStep {
			if at == "STARTTLS" {
				return notifytest.SMTPStep{Reply: "454 4.7.0 TLS not available"}
			}
			return notifytest.SMTPStep{}
		}})
		rc, _, err := send(t, newNotifier(t), relaySettings(srv, "starttls"), firing(""), nil)
		if r := smtpReply(t, err); r.Code != 454 || rc.Status != 454 {
			t.Errorf("reply %+v status %d, want 454", r, rc.Status)
		}
		if o := notify.Classify(err, false); o.Kind != notify.KindRetryable || o.Class != secrets.ClassSMTPReply {
			t.Errorf("outcome %+v, want retryable smtp_reply", o)
		}
	})
	t.Run("RCPT 550 then a stalled RSET", func(t *testing.T) {
		srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{On: func(_ int, at string) notifytest.SMTPStep {
			switch at {
			case "RCPT":
				return notifytest.SMTPStep{Reply: "550 5.1.1 no such mailbox"}
			case "RSET":
				return notifytest.SMTPStep{Stall: 5 * time.Second}
			}
			return notifytest.SMTPStep{}
		}})
		start := time.Now()
		_, _, err := send(t, lax(t), relaySettings(srv, "none"), firing(""), nil)
		if r := smtpReply(t, err); r.Code != 550 {
			t.Errorf("reply %+v, want 550", r)
		}
		if el := time.Since(start); el > 3*time.Second {
			t.Errorf("the send took %v: the cleanup is not bounded to 1 s", el)
		}
		if errors.Is(err, context.DeadlineExceeded) || notify.Classify(err, false).Class == secrets.ClassTimeout {
			t.Error("the result is a timeout, want the first reply")
		}
	})
	for _, tc := range []struct {
		name string
		ext  []string
		sent bool
	}{{"bare SIZE", []string{"SIZE", "8BITMIME"}, true}, {"SIZE 0", []string{"SIZE 0"}, true}, {"SIZE 100", []string{"SIZE 100"}, false}} {
		t.Run(tc.name, func(t *testing.T) {
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Ext: tc.ext})
			rc, _, err := send(t, lax(t), relaySettings(srv, "none"), firing(""), nil)
			if tc.sent {
				if err != nil || rc.Status != 250 || len(srv.Data()) != 1 {
					t.Errorf("err %v status %d, %d messages; want sent", err, rc.Status, len(srv.Data()))
				}
				return
			}
			if r := smtpReply(t, err); r.Code != 0 || r.Reason != "size_exceeded" {
				t.Errorf("reply %+v, want {0 size_exceeded}", r)
			}
			for _, s := range srv.Sessions() {
				for _, l := range s.Commands() {
					if strings.HasPrefix(l, "MAIL") {
						t.Error("MAIL sent over the SIZE limit")
					}
				}
			}
		})
	}
}

// TestEmailFrame (R3-3, R3-4): a stored body whose envelope frame is not exactly valid fails
// internal before any connection; frame-like lines in the message are payload; a message of
// exactly SIZE is sent; a malformed Thread gives no In-Reply-To and counts.
func TestEmailFrame(t *testing.T) {
	srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{})
	nt := lax(t)
	s := relaySettings(srv, "none")
	mime := "Subject: x\r\n\r\nhello\r\n"
	r101 := make([]string, 101)
	for i := range r101 {
		r101[i] = "R <ops" + strconv.Itoa(i) + "@example.test>\r\n"
	}
	bad := map[string]string{
		"no version":          "F <a@example.test>\r\nR <ops@example.test>\r\n\r\n" + mime,
		"version 2":           "PULSUS-ENVELOPE 2\r\nF <a@example.test>\r\nR <ops@example.test>\r\n\r\n" + mime,
		"two F":               "PULSUS-ENVELOPE 1\r\nF <a@example.test>\r\nF <b@example.test>\r\nR <ops@example.test>\r\n\r\n" + mime,
		"no R":                "PULSUS-ENVELOPE 1\r\nF <a@example.test>\r\n\r\n" + mime,
		"101 R":               "PULSUS-ENVELOPE 1\r\nF <a@example.test>\r\n" + strings.Join(r101, "") + "\r\n" + mime,
		"non-canonical":       "PULSUS-ENVELOPE 1\r\nF <a@example.test>\r\nR <ops@EXAMPLE.test>\r\n\r\n" + mime,
		"bad domain":          "PULSUS-ENVELOPE 1\r\nF <a@example.test>\r\nR <ops@bad_domain.example>\r\n\r\n" + mime,
		"duplicate recipient": "PULSUS-ENVELOPE 1\r\nF <a@example.test>\r\nR <ops@example.test>\r\nR <ops@example.test>\r\n\r\n" + mime,
		"no empty line":       "PULSUS-ENVELOPE 1\r\nF <a@example.test>\r\nR <ops@example.test>\r\n",
		"empty MIME":          "PULSUS-ENVELOPE 1\r\nF <a@example.test>\r\nR <ops@example.test>\r\n\r\n",
		"bare LF":             "PULSUS-ENVELOPE 1\nF <a@example.test>\nR <ops@example.test>\n\n" + mime,
	}
	for name, b := range bad {
		_, _, err := send(t, nt, s, nil, []byte(b))
		if o := notify.Classify(err, false); o.Class != secrets.ClassInternal || o.Kind != notify.KindPermanent {
			t.Errorf("%s: outcome %+v, want permanent internal", name, o)
		}
		if got := nt.Wire([]byte(b)); !bytes.Equal(got, []byte(b)) {
			t.Errorf("%s: Wire changed a bad body", name)
		}
	}
	if srv.Conns() != 0 {
		t.Errorf("%d connections for bad frames, want 0", srv.Conns())
	}

	n := firing("")
	n.Body = "R <x@example.test>\nPULSUS-ENVELOPE 1\nF <y@example.test>\n"
	if _, _, err := send(t, nt, s, n, nil); err != nil {
		t.Fatalf("send: %v", err)
	}
	sess := srv.Sessions()
	if len(sess) != 1 {
		t.Fatalf("%d sessions", len(sess))
	}
	var rcpt []string
	for _, l := range sess[0].Commands() {
		if strings.HasPrefix(l, "RCPT") || strings.HasPrefix(l, "MAIL") {
			rcpt = append(rcpt, l)
		}
	}
	if strings.Join(rcpt, "|") != "MAIL FROM:<alerts@example.test>|RCPT TO:<ops@example.test>|RCPT TO:<lead@example.test>" {
		t.Errorf("envelope %v, want the settings' addresses only", rcpt)
	}
	if len(sess[0].Data) != 1 || !bytes.Contains(sess[0].Data[0], []byte("\r\nR <x@example.test>\r\nPULSUS-ENVELOPE 1\r\n")) {
		t.Errorf("the frame-like lines are not in the message")
	}

	body := renderBody(t, nt, firing(""), deliveryCtx(t, s, nflogKey(1), fixedNow))
	exact := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Ext: []string{"SIZE " + strconv.Itoa(len(nt.Wire(body)))}})
	if rc, _, err := send(t, nt, relaySettings(exact, "none"), nil, body); err != nil || rc.Status != 250 {
		t.Errorf("a message of exactly SIZE: %v, status %d", err, rc.Status)
	}
	if got := exact.Data(); len(got) != 1 || !bytes.Equal(got[0], nt.Wire(body)) {
		t.Errorf("the relay got %d messages; want the MIME suffix once", len(got))
	}

	before := testutil.ToFloat64(nt.threadInvalid)
	short := nflogKey(1)
	for _, thread := range []string{"zz", hex.EncodeToString(short[:31])} {
		b := renderBody(t, nt, firing(thread), deliveryCtx(t, s, nflogKey(0x21), fixedNow))
		if bytes.Contains(b, []byte("In-Reply-To:")) || bytes.Contains(b, []byte("References:")) {
			t.Errorf("thread %q: the message replies", thread)
		}
	}
	if got := testutil.ToFloat64(nt.threadInvalid) - before; got != 2 {
		t.Errorf("thread counter +%v, want +2", got)
	}
	if b := renderBody(t, nt, firing(""), deliveryCtx(t, s, nflogKey(0x21), fixedNow)); bytes.Contains(b, []byte("In-Reply-To:")) ||
		testutil.ToFloat64(nt.threadInvalid)-before != 2 {
		t.Error("an absent thread replies or counts")
	}
}

// TestSMTPFinalReplyComplete (#574 review r1 #2): after DATA only a complete, CRLF-terminated 250
// is delivered. A final reply cut after 1, 2 or 4 bytes is an unknown outcome (connection_reset,
// retried), never delivered and never permanent; another 2xx is not delivered.
func TestSMTPFinalReplyComplete(t *testing.T) {
	for _, partial := range []string{"2", "25", "250 "} {
		t.Run(strconv.Itoa(len(partial))+" bytes", func(t *testing.T) {
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{On: onAt(1, "DOT", notifytest.SMTPStep{Reply: partial, Cut: true})})
			rc, _, err := send(t, lax(t), relaySettings(srv, "none"), firing(""), nil)
			if o := notify.Classify(err, false); o.Kind != notify.KindRetryable || o.Class != secrets.ClassConnectionReset || rc.Status != 0 {
				t.Errorf("outcome %+v status %d, want a retryable connection_reset and no status", o, rc.Status)
			}
		})
	}
	srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{On: onAt(1, "DOT", notifytest.SMTPStep{Reply: "251 2.0.0 queued elsewhere"})})
	rc, _, err := send(t, lax(t), relaySettings(srv, "none"), firing(""), nil)
	if err == nil || rc.Status != 251 {
		t.Errorf("a final 251: %v, status %d; want not delivered", err, rc.Status)
	}
}

// onAt answers at point at of connection conn with step.
func onAt(conn int, at string, step notifytest.SMTPStep) func(int, string) notifytest.SMTPStep {
	return func(c int, a string) notifytest.SMTPStep {
		if c == conn && a == at {
			return step
		}
		return notifytest.SMTPStep{}
	}
}

// TestSMTPAuthBufferZeroed (#574 review r1 #3): each credential line, AUTH PLAIN's and both of
// AUTH LOGIN's, is written from one buffer that is all zeros once the send returns, whatever the
// outcome.
func TestSMTPAuthBufferZeroed(t *testing.T) {
	for _, tc := range []struct {
		name string
		ext  []string
		on   func(int, string) notifytest.SMTPStep
		n    int
	}{
		{"PLAIN accepted", []string{"AUTH PLAIN"}, nil, 1},
		{"LOGIN accepted", []string{"AUTH LOGIN"}, nil, 2},
		{"PLAIN refused", []string{"AUTH PLAIN"}, onAt(1, "AUTH-RESPONSE", notifytest.SMTPStep{Reply: "535 5.7.8 no"}), 1},
		{"PLAIN dropped", []string{"AUTH PLAIN"}, onAt(1, "AUTH-RESPONSE", notifytest.SMTPStep{Drop: true}), 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var written [][]byte
			old := secretWritten
			secretWritten = func(b []byte) { written = append(written, b) }
			t.Cleanup(func() { secretWritten = old })
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS, Ext: tc.ext, On: tc.on})
			s := relaySettings(srv, "tls")
			s["auth"] = map[string]any{"username": "relay-user", "password": map[string]any{"ref": "01890000-0000-7000-8000-0000000000ab"}}
			id, err := RelayIdentity(raw(t, s))
			if err != nil {
				t.Fatal(err)
			}
			s["auth"].(map[string]any)["relay"] = id
			nt := newNotifier(t)
			dc := deliveryCtx(t, s, nflogKey(1), fixedNow)
			body := renderBody(t, nt, firing(""), dc)
			dc.Body, dc.Org, dc.Timeout = body, testOrg, 10*time.Second
			dc.Egress = egress.New(egress.Policy{Mode: egress.ModeOpen, Exceptions: map[core.OrgID][]netip.Prefix{testOrg: {netip.MustParsePrefix("127.0.0.0/8")}}},
				egress.Options{Resolver: resolver{}})
			dc.Secrets = map[string][]byte{"auth.password": []byte("pass-SENTINEL-0123")}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			_, _ = nt.Send(ctx, &notify.RenderedNotification{}, dc)
			if len(written) != tc.n {
				t.Fatalf("%d credential lines written, want %d", len(written), tc.n)
			}
			for i, b := range written {
				if len(b) < 2 || bytes.Count(b, []byte{0}) != len(b) {
					t.Errorf("credential buffer %d is not zeroed: %q", i, b)
				}
			}
		})
	}
}

// TestSMTPTLSVersionAlert (#574 review r1 #6): a relay that refuses every TLS version the client
// offers answers with a protocol-version alert over TCP; the send is the permanent class tls.
func TestSMTPTLSVersionAlert(t *testing.T) {
	srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS, MaxTLS: tls.VersionTLS11})
	_, _, err := send(t, newNotifier(t), relaySettings(srv, "tls"), firing(""), nil)
	if o := notify.Classify(err, false); o.Class != secrets.ClassTLS || o.Kind != notify.KindPermanent {
		t.Errorf("outcome %+v, want permanent tls", o)
	}
}

// TestEmailVerifyNameOneSource (#574 review r3 #8): the TLS verification name comes from one
// function, used by both the relay binding and the handshake. A tls.serverName override that
// would verify differently once normalised (a dotted IPv4 literal, a trailing dot, upper case, a
// non-canonical IPv6) is refused at save with contact.settings.invalid, so a stored name is
// canonical. Against a relay whose certificate holds only the IP 127.0.0.1 and one whose
// certificate holds only a DNS name, the name the binding hashed is exactly the one verified.
func TestEmailVerifyNameOneSource(t *testing.T) {
	nt := newNotifier(t)
	for _, bad := range []string{"127.0.0.1.", "smtp.example.test.", "SMTP.example.test", "2001:DB8::1", "2001:db8:0::1"} {
		f := problems(t, nt, with("tls", map[string]any{"serverName": bad}))
		if len(f) != 1 || f[0] != (notify.FieldError{Pointer: "/tls/serverName", MessageKey: "contact.settings.invalid"}) {
			t.Errorf("serverName %q: %+v, want contact.settings.invalid at /tls/serverName", bad, f)
		}
	}
	for _, good := range []string{"127.0.0.1", "smtp.example.test", "2001:db8::1"} {
		if f := problems(t, nt, with("tls", map[string]any{"serverName": good})); f != nil {
			t.Errorf("serverName %q: %+v, want valid", good, f)
		}
	}

	ipOnly := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS, CertIPs: []net.IP{net.IPv4(127, 0, 0, 1)}})
	dnsOnly := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS, CertDNS: []string{notifytest.SMTPName}})
	at := func(srv *notifytest.SMTPServer, host, override string) map[string]any {
		s := relaySettings(srv, "tls")
		s["host"] = host
		tlsSet := map[string]any{"caCertPem": srv.CAPEM}
		if override != "" {
			tlsSet["serverName"] = override
		}
		s["tls"] = tlsSet
		return s
	}
	identity := func(s map[string]any) string {
		id, err := RelayIdentity(raw(t, s))
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	cases := []struct {
		name string
		s    map[string]any
		ok   bool
	}{
		{"IP literal, IP certificate", at(ipOnly, "127.0.0.1", ""), true},
		{"IP override, IP certificate", at(ipOnly, notifytest.SMTPName, "127.0.0.1"), true},
		{"DNS override, IP certificate", at(ipOnly, "127.0.0.1", notifytest.SMTPName), false},
		{"DNS name, DNS certificate", at(dnsOnly, notifytest.SMTPName, ""), true},
		{"IP literal, DNS certificate", at(dnsOnly, "127.0.0.1", ""), false},
		{"DNS override, DNS certificate", at(dnsOnly, "127.0.0.1", notifytest.SMTPName), true},
	}
	for _, tc := range cases {
		_, _, err := send(t, nt, tc.s, firing(""), nil)
		if (err == nil) != tc.ok {
			t.Errorf("%s: %v, want delivered %v", tc.name, err, tc.ok)
		}
		if !tc.ok && notify.Classify(err, false).Class != secrets.ClassTLS {
			t.Errorf("%s: class %s, want tls", tc.name, notify.Classify(err, false).Class)
		}
	}
	// Settings that verify against the same name hash alike; a different name never does.
	if identity(at(ipOnly, "127.0.0.1", "")) != identity(at(ipOnly, "127.0.0.1", "127.0.0.1")) {
		t.Error("the implicit and the explicit IP verification name hash differently")
	}
	if identity(at(ipOnly, "127.0.0.1", "127.0.0.1")) == identity(at(ipOnly, "127.0.0.1", notifytest.SMTPName)) {
		t.Error("an IP and a DNS verification name hash alike")
	}
}

// TestSMTPCancelAfterHandshake (#574 review r4 #9): a send cancelled between the TLS handshake's
// completion and the restore of its deadline returns promptly, cancelled, and sends no AUTH: the
// cancellation closes the connection, so the restored deadline cannot revive it.
func TestSMTPCancelAfterHandshake(t *testing.T) {
	srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS})
	s := relaySettings(srv, "tls")
	s["auth"] = map[string]any{"username": "relay-user", "password": map[string]any{"ref": "01890000-0000-7000-8000-0000000000ab"}}
	id, err := RelayIdentity(raw(t, s))
	if err != nil {
		t.Fatal(err)
	}
	s["auth"].(map[string]any)["relay"] = id
	nt := newNotifier(t)
	dc := deliveryCtx(t, s, nflogKey(1), fixedNow)
	dc.Body, dc.Org, dc.Timeout = renderBody(t, nt, firing(""), dc), testOrg, 10*time.Second
	dc.Egress = egress.New(egress.Policy{Mode: egress.ModeOpen, Exceptions: map[core.OrgID][]netip.Prefix{testOrg: {netip.MustParsePrefix("127.0.0.0/8")}}},
		egress.Options{Resolver: resolver{}})
	dc.Secrets = map[string][]byte{"auth.password": []byte("pw-0123456789")}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	closed := make(chan struct{})
	oldClosed, oldHandshake := cancelClosed, afterHandshake
	cancelClosed = func() { close(closed) }
	afterHandshake = func() {
		cancel()
		// The cancellation's callback has closed the connection before the deadline is restored.
		select {
		case <-closed:
		case <-time.After(5 * time.Second):
			t.Error("the cancellation did not close the connection within 5 s")
		}
	}
	t.Cleanup(func() { cancelClosed, afterHandshake = oldClosed, oldHandshake })
	start := time.Now()
	_, err = nt.Send(ctx, &notify.RenderedNotification{}, dc)
	if el := time.Since(start); el > 2*time.Second {
		t.Errorf("the cancelled send returned after %v", el)
	}
	if !errors.Is(err, context.Canceled) {
		t.Errorf("error %v, want context.Canceled", err)
	}
	waitClosed(t, srv)
	for _, sess := range srv.Sessions() {
		for _, l := range sess.Commands() {
			if strings.HasPrefix(l, "AUTH") || strings.HasPrefix(l, "EHLO") {
				t.Errorf("%q sent after the cancellation", l)
			}
		}
	}
}
