package secrets

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/url"
	"os"
	"regexp"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
)

// unit:secret-redaction (T18-030): TestPlainRedacted, TestSendError*, TestStackHasNoArguments,
// TestUseShortSecret, telemetry's TestScrubHandler.

// logged returns the slog JSON and text output of logging args.
func logged(args ...any) []byte {
	var buf bytes.Buffer
	slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})).Error("send", args...)
	slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})).Error("send", args...)
	return buf.Bytes()
}

func TestPlainRedacted(t *testing.T) {
	v := "s3cr3t-value-0123"
	p := newPlain([]byte(v))
	var out bytes.Buffer
	for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q"} {
		s := fmt.Sprintf(verb, p)
		if !strings.Contains(s, "[redacted]") {
			t.Errorf("%s = %q, want [redacted]", verb, s)
		}
		out.WriteString(s)
	}
	out.Write(logged("secret", p))
	j, err := json.Marshal(map[string]any{"p": p})
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(j, []byte("[redacted]")) {
		t.Errorf("json %s", j)
	}
	out.Write(j)
	txt, _ := p.MarshalText()
	out.Write(txt)
	out.WriteString(fmt.Errorf("wrapped: %v", p).Error())
	out.WriteString(p.String() + p.GoString())
	secretstest.AssertAbsent(t, []byte(v), out.Bytes())

	var seen []byte
	if err := p.Use(func(b []byte) error {
		if string(b) != v {
			t.Errorf("Use saw %d bytes, not the value", len(b))
		}
		seen = b
		return nil
	}); err != nil {
		t.Fatalf("Use: %v", err)
	}
	if len(seen) == 0 || !bytes.Equal(seen, make([]byte, len(seen))) {
		t.Error("the slice fn saw is not zeroed after Use")
	}
	if err := p.Use(func([]byte) error { return nil }); !errors.Is(err, ErrUsed) {
		t.Errorf("second Use = %v, want ErrUsed", err)
	}
}

const freeV = "q7Lr2xWm9TzKv4Hp"

// encodings are the forms a send path could put a value in.
func encodings(v string) []string {
	return []string{v, fmt.Sprintf("%x", v), fmt.Sprintf("%X", v), fmt.Sprintf("%q", v), url.QueryEscape(v), url.PathEscape(v),
		base64.StdEncoding.EncodeToString([]byte(v)), base64.URLEncoding.EncodeToString([]byte(v))}
}

func checkFixed(t *testing.T, err error, values ...string) *SendError {
	t.Helper()
	var se *SendError
	if !errors.As(err, &se) {
		t.Fatalf("err %T, want *SendError", err)
	}
	if err.Error() != "send failed: internal error during send" {
		t.Errorf("Error() = %q", err.Error())
	}
	if errors.Unwrap(err) != nil {
		t.Error("errors.Unwrap is not nil")
	}
	var ue *url.Error
	if errors.As(err, &ue) {
		t.Error("errors.As(*url.Error) is true")
	}
	hay := [][]byte{[]byte(err.Error()), []byte(se.Stack()), logged("err", err, "class", se.Class, "stack", se.Stack())}
	for _, v := range values {
		secretstest.AssertAbsent(t, []byte(v), hay...)
	}
	return se
}

func TestSendErrorNoFreeText(t *testing.T) {
	w := "Hp4vKzT9mWx2rL7q"
	for i, enc := range encodings(freeV) {
		errs := []error{
			errors.New(enc),
			&url.Error{Op: "Post", URL: "https://example.invalid/" + enc, Err: errors.New(enc)},
			&net.OpError{Op: "dial", Net: "tcp", Err: errors.New(enc)},
		}
		for j, e := range errs {
			err := newPlain([]byte(freeV)).Use(func([]byte) error { return e })
			t.Run(fmt.Sprintf("return-%d-%d", i, j), func(t *testing.T) { _ = checkFixed(t, err, freeV) })
		}
		err := newPlain([]byte(freeV)).Use(func([]byte) error { panic(enc) })
		t.Run(fmt.Sprintf("panic-%d", i), func(t *testing.T) {
			if se := checkFixed(t, err, freeV); se.Stack() == "" {
				t.Error("panic without a stack")
			}
		})
	}
	for name, val := range map[string]any{"error": errors.New(freeV), "bytes": []byte(freeV)} {
		err := newPlain([]byte(freeV)).Use(func([]byte) error { panic(val) })
		t.Run("panic-"+name, func(t *testing.T) { _ = checkFixed(t, err, freeV) })
	}
	err := UseAll([]Plain{newPlain([]byte(freeV)), newPlain([]byte(w))}, func(bs [][]byte) error {
		if len(bs) != 2 || string(bs[0]) != freeV || string(bs[1]) != w {
			t.Error("UseAll did not pass both values")
		}
		return fmt.Errorf("post %s %x: failed", bs[0], bs[1])
	})
	_ = checkFixed(t, err, freeV, w)
	err = UseAll([]Plain{newPlain([]byte(freeV)), newPlain([]byte(w))}, func([][]byte) error { panic(freeV + w) })
	_ = checkFixed(t, err, freeV, w)
}

func TestSendErrorClassify(t *testing.T) {
	v := freeV
	cases := []struct {
		err    error
		class  SendClass
		detail string
	}{
		{fmt.Errorf("post %s: %w", v, context.DeadlineExceeded), ClassTimeout, "receiver did not answer in time"},
		{fmt.Errorf("%s: %w", v, &HTTPStatus{Code: 503, RetryAfter: 7 * time.Second}), ClassHTTPStatus, "receiver answered HTTP 503"},
		{fmt.Errorf("%s: %w", v, context.Canceled), ClassCanceled, "send cancelled"},
		{&net.DNSError{Err: v, Name: v}, ClassDNS, "receiver host name did not resolve"},
		{&net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}, ClassConnectRefused, "receiver refused the connection"},
		{&net.OpError{Op: "read", Err: syscall.ECONNRESET}, ClassConnectionReset, "receiver reset the connection"},
		{&net.OpError{Op: "write", Err: syscall.EPIPE}, ClassConnectionReset, "receiver reset the connection"},
		{&url.Error{Op: "Post", URL: v, Err: io.ErrUnexpectedEOF}, ClassConnectionReset, "receiver reset the connection"},
		{&url.Error{Op: "Post", URL: v, Err: io.EOF}, ClassConnectionReset, "receiver reset the connection"},
		{x509.UnknownAuthorityError{}, ClassTLS, "TLS handshake with the receiver failed"},
		{&net.OpError{Op: "remote error", Err: errors.New("tls: protocol version not supported")}, ClassTLS, "TLS handshake with the receiver failed"},
		{fmt.Errorf("%s: %w", v, ErrBodyTooLarge), ClassBodyTooLarge, "response body too large"},
	}
	for _, c := range cases {
		e := c.err
		err := newPlain([]byte(v)).Use(func([]byte) error { return e })
		var se *SendError
		if !errors.As(err, &se) {
			t.Errorf("%s: %T, want *SendError", c.class, err)
			continue
		}
		if se.Class != c.class || se.Detail != c.detail || err.Error() != "send failed: "+c.detail {
			t.Errorf("class %q detail %q Error %q, want %q %q", se.Class, se.Detail, err.Error(), c.class, c.detail)
		}
		secretstest.AssertAbsent(t, []byte(v), []byte(err.Error()))
		switch c.class {
		case ClassTimeout:
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Error("timeout: errors.Is(DeadlineExceeded) false")
			}
		case ClassHTTPStatus:
			var hs *HTTPStatus
			if se.Status != 503 || se.RetryAfter != 7*time.Second || !errors.As(err, &hs) || hs.Code != 503 {
				t.Errorf("http_status: Status %d RetryAfter %v", se.Status, se.RetryAfter)
			}
		}
	}
}

//go:noinline
func leaf(a, b, c uint64) uint64 {
	if a+b+c != 0 {
		panic("leaf")
	}
	return a ^ b ^ c
}

func TestStackHasNoArguments(t *testing.T) {
	raw := []byte(freeV + freeV)[:24]
	words := []uint64{binary.BigEndian.Uint64(raw[0:]), binary.BigEndian.Uint64(raw[8:]), binary.BigEndian.Uint64(raw[16:])}
	err := newPlain([]byte(freeV)).Use(func([]byte) error {
		leaf(words[0], words[1], words[2])
		return nil
	})
	var se *SendError
	if !errors.As(err, &se) {
		t.Fatalf("%T, want *SendError", err)
	}
	line := regexp.MustCompile(`^\S+ \S+:\d+$`)
	sawLeaf := false
	for _, l := range strings.Split(strings.TrimSpace(se.Stack()), "\n") {
		if !line.MatchString(l) {
			t.Errorf("stack line %q is not \"function file:line\"", l)
		}
		if strings.Contains(l, ".leaf ") {
			sawLeaf = true
		}
	}
	if !sawLeaf {
		t.Errorf("stack lacks leaf:\n%s", se.Stack())
	}
	frames := Frames()
	if !strings.Contains(frames, "TestStackHasNoArguments") {
		t.Errorf("Frames() lacks its caller:\n%s", frames)
	}
	hay := [][]byte{[]byte(se.Stack()), []byte(frames), logged("err", err, "stack", se.Stack())}
	secretstest.AssertAbsent(t, []byte(freeV), hay...)
	for _, w := range words {
		for _, f := range []string{fmt.Sprintf("%x", w), "0x" + fmt.Sprintf("%x", w)} {
			for _, h := range hay {
				if bytes.Contains(h, []byte(f)) {
					t.Errorf("an argument word appears in the stack output")
				}
			}
		}
	}
}

func TestUseShortSecret(t *testing.T) {
	v := "ab1"
	err := newPlain([]byte(v)).Use(func([]byte) error { return errors.New("post failed: token " + v) })
	var se *SendError
	if !errors.As(err, &se) || err.Error() != "send failed: internal error during send" {
		t.Fatalf("err %v", err)
	}
	if strings.Contains(err.Error(), v) || strings.Contains(se.Stack(), v) {
		t.Error("short value in Error() or Stack()")
	}
}

// TestContentKind: a test send reports the receiver's content type only as a fixed kind.
func TestContentKind(t *testing.T) {
	cases := map[string]ContentKind{
		"application/json; charset=utf-8": ContentJSON, "application/problem+json": ContentJSON,
		"text/plain": ContentText, "TEXT/HTML; charset=x": ContentHTML, "application/xml": ContentXML,
		"text/xml": ContentXML, "application/octet-stream": ContentOther, "": ContentNone,
		"q7Lr2xWm9TzKv4Hp/x": ContentOther, "not a type": ContentOther,
	}
	for in, want := range cases {
		if got := ContentKindOf(in); got != want {
			t.Errorf("ContentKindOf(%q) = %q, want %q", in, got, want)
		}
	}
}

// leakyErr is a value-type error whose field holds the secret: a send path's own error type.
type leakyErr struct{ Token string }

func (leakyErr) Error() string { return "post failed" }

// TestSendErrorFormatsSafeFieldsOnly (review r1 #1): a SendError keeps nothing of fn's error, so
// no verb prints a field of it; errors.Is still answers for the deadline and cancel sentinels.
func TestSendErrorFormatsSafeFieldsOnly(t *testing.T) {
	cases := []struct {
		err  error
		is   []error
		isnt []error
	}{
		{leakyErr{Token: freeV}, nil, []error{context.Canceled, context.DeadlineExceeded}},
		{fmt.Errorf("wrap: %w", leakyErr{Token: freeV}), nil, []error{context.Canceled, context.DeadlineExceeded}},
		{fmt.Errorf("%w: %w", leakyErr{Token: freeV}, context.DeadlineExceeded), []error{context.DeadlineExceeded}, []error{context.Canceled}},
		{fmt.Errorf("%w: %w", leakyErr{Token: freeV}, context.Canceled), []error{context.Canceled}, []error{context.DeadlineExceeded}},
		{&net.OpError{Op: "read", Err: fmt.Errorf("%w: %w", leakyErr{Token: freeV}, os.ErrDeadlineExceeded)}, []error{os.ErrDeadlineExceeded}, nil},
		{fmt.Errorf("%w: %w", leakyErr{Token: freeV}, &HTTPStatus{Code: 429, RetryAfter: time.Second}), nil, nil},
	}
	for i, c := range cases {
		e := c.err
		err := newPlain([]byte(freeV)).Use(func([]byte) error { return e })
		var out bytes.Buffer
		for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%x", "%X", "%T %v"} {
			_, _ = fmt.Fprintf(&out, verb+"\n", err)
		}
		var se *SendError
		if !errors.As(err, &se) {
			t.Fatalf("case %d: %T", i, err)
		}
		_, _ = fmt.Fprintf(&out, "%#v %+v %v", *se, *se, []any{se})
		out.Write(logged("err", err, "se", se))
		secretstest.AssertAbsent(t, []byte(freeV), out.Bytes())
		if strings.Contains(out.String(), "leakyErr") || strings.Contains(out.String(), "Token") {
			t.Errorf("case %d: the callback error's type or field is printed: %s", i, out.String())
		}
		for _, target := range c.is {
			if !errors.Is(err, target) {
				t.Errorf("case %d: errors.Is(%v) false", i, target)
			}
		}
		for _, target := range c.isnt {
			if errors.Is(err, target) {
				t.Errorf("case %d: errors.Is(%v) true", i, target)
			}
		}
		var lk leakyErr
		if errors.As(err, &lk) {
			t.Errorf("case %d: errors.As reaches the callback error", i)
		}
	}
	// The status numbers stay reachable.
	err := newPlain([]byte(freeV)).Use(func([]byte) error { return &HTTPStatus{Code: 429, RetryAfter: time.Second} })
	var hs *HTTPStatus
	if !errors.As(err, &hs) || hs.Code != 429 || hs.RetryAfter != time.Second {
		t.Errorf("errors.As(*HTTPStatus) = %v", hs)
	}
}

// TestNoKeyBytesPrinted (review r1 #1, the same check for the other holders of key or value
// bytes): the keyring, the DEK cache and an Input print no bytes.
func TestNoKeyBytesPrinted(t *testing.T) {
	key := []byte(freeV + freeV)
	ring, err := NewKeyring(key, [][]byte{[]byte("Hp4vKzT9mWx2rL7qHp4vKzT9mWx2rL7q")})
	if err != nil {
		t.Fatal(err)
	}
	c := newDEKCache(4, time.Hour, time.Now)
	c.put(uuid.New(), uuid.New(), []byte(freeV+freeV))
	in := Input{op: OpSet, value: []byte(freeV)}
	var out bytes.Buffer
	for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%x"} {
		_, _ = fmt.Fprintf(&out, verb+" "+verb+" "+verb+"\n", ring, c, in)
	}
	out.Write(logged("ring", ring, "in", in))
	secretstest.AssertAbsent(t, []byte(freeV), out.Bytes())
	secretstest.AssertAbsent(t, []byte("Hp4vKzT9mWx2rL7q"), out.Bytes())
	if !strings.Contains(out.String(), ring.CurrentID()) {
		t.Errorf("the keyring does not name its id: %s", out.String())
	}
}

// refuser is an egress refusal as the egress client returns it: a fixed reason, and text that
// must never leave UseAll.
type refuser struct{ reason, host string }

func (r refuser) Error() string   { return "refused " + r.host + " (" + r.reason + ")" }
func (r refuser) Refusal() string { return r.reason }

// TestSendErrorRefusal (#615): a refusal keeps only its fixed reason, under class internal with
// its own fixed text; a reason off the safe pattern is dropped, and nothing else of the error is
// printed.
func TestSendErrorRefusal(t *testing.T) {
	err := newPlain([]byte(freeV)).Use(func([]byte) error { return fmt.Errorf("post: %w", refuser{"denied_cidr", freeV}) })
	var se *SendError
	if !errors.As(err, &se) {
		t.Fatalf("%T, want *SendError", err)
	}
	if se.Class != ClassInternal || se.Refusal != "denied_cidr" || err.Error() != "send failed: egress policy refused the receiver" {
		t.Fatalf("class %q refusal %q Error %q, want internal, denied_cidr, the refusal text", se.Class, se.Refusal, err.Error())
	}
	var out bytes.Buffer
	for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q"} {
		_, _ = fmt.Fprintf(&out, verb+"\n", err)
	}
	if !strings.Contains(out.String(), "denied_cidr") {
		t.Errorf("%%#v does not show the refusal: %s", out.String())
	}
	secretstest.AssertAbsent(t, []byte(freeV), out.Bytes())
	// Token-shaped values outside the six refusal reasons (a single-label host, a lower-case
	// credential) never leave UseAll (#632 review r1 #1).
	for _, bad := range []string{freeV, "", "Denied", "a b", strings.Repeat("x", 33), "intranet", "hunter_two", "address"} {
		err := newPlain([]byte(freeV)).Use(func([]byte) error { return refuser{bad, freeV} })
		if !errors.As(err, &se) || se.Refusal != "" || se.Class != ClassInternal || err.Error() != "send failed: internal error during send" {
			t.Errorf("reason %q: refusal %q class %q Error %q, want none, internal", bad, se.Refusal, se.Class, err.Error())
		}
		if bad == "" {
			continue
		}
		var out bytes.Buffer
		for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%x"} {
			_, _ = fmt.Fprintf(&out, verb+"\n", err)
		}
		_, _ = fmt.Fprintf(&out, "%#v %+v", *se, *se)
		if strings.Contains(out.String(), bad) {
			t.Errorf("reason %q is printed: %s", bad, out.String())
		}
	}
}

// TestSendErrorReason (#574, T18-030): a receiver reason is kept only when it is one of the fixed
// tokens; an SMTP reply keeps its code only, and a local stop its reason. Every format prints the
// fixed fields only.
func TestSendErrorReason(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		class  SendClass
		status int
		reason ReceiverReason
		text   string
	}{
		{"slack token", &HTTPStatus{Code: 404, Reason: "channel_not_found"}, ClassHTTPStatus, 404, "channel_not_found",
			"send failed: receiver answered HTTP 404 (channel_not_found)"},
		{"made-up token", &HTTPStatus{Code: 400, Reason: "xoxb-SENTINEL-made-up"}, ClassHTTPStatus, 400, "",
			"send failed: receiver answered HTTP 400"},
		{"smtp 550", &SMTPReply{Code: 550}, ClassSMTPReply, 550, "", "send failed: receiver answered SMTP 550"},
		{"smtp 451", fmt.Errorf("rcpt: %w", &SMTPReply{Code: 451}), ClassSMTPReply, 451, "", "send failed: receiver answered SMTP 451"},
		{"smtp local", &SMTPReply{Reason: "size_exceeded"}, ClassSMTPReply, 0, "size_exceeded", "send failed: SMTP send stopped (size_exceeded)"},
		{"smtp local made-up", &SMTPReply{Reason: "xoxb-SENTINEL-made-up"}, ClassSMTPReply, 0, "", "send failed: SMTP send stopped"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := newPlain([]byte(freeV)).Use(func([]byte) error { return tc.err })
			var se *SendError
			if !errors.As(err, &se) {
				t.Fatalf("%T, want *SendError", err)
			}
			if se.Class != tc.class || se.Status != tc.status || se.Reason != tc.reason || err.Error() != tc.text {
				t.Errorf("class %q status %d reason %q Error %q, want %q %d %q %q", se.Class, se.Status, se.Reason, err.Error(),
					tc.class, tc.status, tc.reason, tc.text)
			}
			var out bytes.Buffer
			for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%x"} {
				_, _ = fmt.Fprintf(&out, verb+"\n", err)
			}
			if strings.Contains(out.String(), "SENTINEL") {
				t.Errorf("a made-up reason is printed: %s", out.String())
			}
			if tc.reason != "" && !strings.Contains(se.GoString(), string(tc.reason)) {
				t.Errorf("GoString %s does not carry the reason", se.GoString())
			}
			var hs *HTTPStatus
			if errors.As(err, &hs) != (tc.class == ClassHTTPStatus) || (hs != nil && (hs.Code != tc.status || hs.Reason != tc.reason)) {
				t.Errorf("As(*HTTPStatus) = %+v, want the status and the kept reason", hs)
			}
			var sr *SMTPReply
			if errors.As(err, &sr) != (tc.class == ClassSMTPReply) || (sr != nil && (sr.Code != tc.status || sr.Reason != tc.reason)) {
				t.Errorf("As(*SMTPReply) = %+v, want the code and the kept reason", sr)
			}
		})
	}
}

// TestClassifyTokenEndpoint (#602, T18-030): a failed token request is class oauth2_token with the
// endpoint's status, a listed reason only, and fixed text; a transport error is token_<class> for
// the five transport classes and token_unreachable otherwise.
func TestClassifyTokenEndpoint(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
		reason ReceiverReason
		text   string
	}{
		{"invalid_client", &TokenEndpoint{Code: 401, Reason: "invalid_client"}, 401, "invalid_client",
			"send failed: token endpoint answered HTTP 401 (invalid_client)"},
		{"made up", &TokenEndpoint{Code: 400, Reason: "made_up"}, 400, "", "send failed: token endpoint answered HTTP 400"},
		{"dns", &TokenEndpoint{Cause: &net.DNSError{Err: "no such host", Name: "SENTINEL.example.test", IsNotFound: true}}, 0, "token_dns",
			"send failed: token endpoint unreachable (token_dns)"},
		{"tls", &TokenEndpoint{Cause: x509.UnknownAuthorityError{}}, 0, "token_tls", "send failed: token endpoint unreachable (token_tls)"},
		{"other", &TokenEndpoint{Cause: errors.New("x SENTINEL")}, 0, "token_unreachable",
			"send failed: token endpoint unreachable (token_unreachable)"},
		{"retry-after", &TokenEndpoint{Code: 429, RetryAfter: 2 * time.Second, Reason: "other"}, 429, "other",
			"send failed: token endpoint answered HTTP 429 (other)"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := newPlain([]byte(freeV)).Use(func([]byte) error { return tc.err })
			var se *SendError
			if !errors.As(err, &se) {
				t.Fatalf("%T, want *SendError", err)
			}
			if se.Class != ClassOAuth2Token || se.Status != tc.status || se.Reason != tc.reason || err.Error() != tc.text {
				t.Errorf("class %q status %d reason %q Error %q, want oauth2_token %d %q %q", se.Class, se.Status, se.Reason, err.Error(),
					tc.status, tc.reason, tc.text)
			}
			if te, ok := tc.err.(*TokenEndpoint); ok && se.RetryAfter != te.RetryAfter {
				t.Errorf("RetryAfter %v, want %v", se.RetryAfter, te.RetryAfter)
			}
			var out bytes.Buffer
			for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%x"} {
				_, _ = fmt.Fprintf(&out, verb+"\n", err)
			}
			if strings.Contains(out.String(), "SENTINEL") {
				t.Errorf("the cause is printed: %s", out.String())
			}
		})
	}
}

// TestKeepReason (T18-030, #757 §3.6): a ticket's reasons are a closed grammar: the field is one of Jira's
// own or a custom field's id, never a receiver's text.
func TestKeepReason(t *testing.T) {
	for r, field := range map[string]string{"ticket_not_closed": "", "ticket_field:customfield_1": "customfield_1", "ticket_field:customfield_0123456789": "customfield_0123456789",
		"ticket_field:project": "project", "ticket_field:priority": "priority", "ticket_field:fixVersions": "fixVersions"} {
		if keepReason(ReceiverReason(r)) != ReceiverReason(r) || !IsTicketReason(r) {
			t.Errorf("%s is dropped, want it kept", r)
		}
		if f, ok := TicketField(r); f != field || ok != (field != "") {
			t.Errorf("TicketField(%s) = %q, %v; want %q", r, f, ok, field)
		}
	}
	for _, r := range []string{"ticket_field:x y", "ticket_field:other", "ticket_field:", "ticket_field", "ticket_field:customfield_", "ticket_field:customfield_12345678901",
		"ticket_field:customfield_1\n", "ticket_field:PROJECT", "xticket_field:project", "conflict", ""} {
		if r != "conflict" && keepReason(ReceiverReason(r)) != "" || IsTicketReason(r) {
			t.Errorf("%q is kept", r)
		}
		if f, ok := TicketField(r); ok {
			t.Errorf("TicketField(%q) = %q", r, f)
		}
	}
}
