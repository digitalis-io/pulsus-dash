package secrets

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/url"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"encoding/base64"

	"github.com/digitalis-io/pulsus-dash/server/internal/telemetry"
)

// redacted is how a Plain prints in every form.
const redacted = "[redacted]"

// Plain is a decrypted secret value (T18-030). It prints "[redacted]" in every form and has no
// accessor: the bytes exist only inside Use or UseAll, are zeroed when fn returns, and one Use
// consumes them. A Plain belongs to its caller; copies share the one value.
type Plain struct{ p *[]byte }

func newPlain(b []byte) Plain { return Plain{p: &b} }

// String is "[redacted]".
func (Plain) String() string { return redacted }

// GoString is "[redacted]".
func (Plain) GoString() string { return redacted }

// Format writes "[redacted]" for every verb.
func (Plain) Format(f fmt.State, _ rune) { _, _ = io.WriteString(f, redacted) }

// LogValue is "[redacted]".
func (Plain) LogValue() slog.Value { return slog.StringValue(redacted) }

// MarshalJSON is the JSON string "[redacted]".
func (Plain) MarshalJSON() ([]byte, error) { return []byte(`"` + redacted + `"`), nil }

// MarshalText is "[redacted]".
func (Plain) MarshalText() ([]byte, error) { return []byte(redacted), nil }

func (p Plain) used() bool { return p.p == nil || *p.p == nil }

// consume zeroes the bytes and marks the Plain used.
func (p Plain) consume() {
	if p.p != nil {
		clear(*p.p)
		*p.p = nil
	}
}

// Use runs fn with the value, once. Afterwards the bytes are zeroed and further calls return
// ErrUsed. A failed fn, an error or a panic, becomes a *SendError with a fixed class and text:
// nothing fn produced (error text, panic value) leaves Use (§4.7). Strings fn builds from b cannot
// be zeroed; fn should not build any.
func (p Plain) Use(fn func(b []byte) error) error {
	if p.used() {
		return ErrUsed
	}
	return UseAll([]Plain{p}, func(bs [][]byte) error { return fn(bs[0]) })
}

// UseAll is Use over several values, for one send that needs them all.
func UseAll(ps []Plain, fn func(bs [][]byte) error) (err error) {
	for _, p := range ps {
		if p.used() {
			return ErrUsed
		}
	}
	bs := make([][]byte, len(ps))
	for i, p := range ps {
		bs[i] = *p.p
	}
	done := false
	defer func() {
		for _, p := range ps {
			p.consume()
		}
		if done {
			return
		}
		// fn panicked (or called runtime.Goexit, which recover does not stop). The panic value
		// is dropped unread.
		if recover() != nil {
			err = &SendError{Class: ClassInternal, Detail: details[ClassInternal], stack: frames(3)}
		}
	}()
	ferr := fn(bs)
	done = true
	if ferr == nil {
		return nil
	}
	return classify(ferr)
}

// SendClass is the fixed class of a failed send (§4.7).
type SendClass string

// The classes, in classify's order.
const (
	ClassHTTPStatus      SendClass = "http_status"
	ClassBodyTooLarge    SendClass = "body_too_large"
	ClassCanceled        SendClass = "canceled"
	ClassTimeout         SendClass = "timeout"
	ClassDNS             SendClass = "dns"
	ClassConnectRefused  SendClass = "connect_refused"
	ClassConnectionReset SendClass = "connection_reset"
	ClassTLS             SendClass = "tls"
	ClassInternal        SendClass = "internal"
)

// details are the fixed texts of the classes (http_status adds the status number).
var details = map[SendClass]string{
	ClassBodyTooLarge:    "response body too large",
	ClassCanceled:        "send cancelled",
	ClassTimeout:         "receiver did not answer in time",
	ClassDNS:             "receiver host name did not resolve",
	ClassConnectRefused:  "receiver refused the connection",
	ClassConnectionReset: "receiver reset the connection",
	ClassTLS:             "TLS handshake with the receiver failed",
	ClassInternal:        "internal error during send",
}

// SendError is the only error Use and UseAll return for a failed fn. Error() is "send failed: "
// + Detail: fixed text plus at most one number. It has no Unwrap; Is asks the inner error, and As
// reaches only *HTTPStatus. Logs and stored rows keep Class, Status, RetryAfter, Detail and, for
// panics, Stack().
type SendError struct {
	Class      SendClass
	Status     int           // http_status only
	RetryAfter time.Duration // http_status only
	Detail     string        // fixed per class, never derived from the inner error's text
	inner      error         // never formatted
	stack      string        // panics only: "function file:line" lines
}

func (e *SendError) Error() string { return "send failed: " + e.Detail }

// Stack is the panic's frames, one "function file:line" per line ("" for a returned error).
func (e *SendError) Stack() string { return e.stack }

// Is reports whether the inner error matches target (errors.Is), without exposing it.
func (e *SendError) Is(target error) bool { return e.inner != nil && errors.Is(e.inner, target) }

// As fills a **HTTPStatus target from the inner error; no other type is reachable.
func (e *SendError) As(target any) bool {
	t, ok := target.(**HTTPStatus)
	if !ok || e.inner == nil {
		return false
	}
	return errors.As(e.inner, t)
}

// HTTPStatus is what fn returns for a non-2xx answer: numbers only, no text.
type HTTPStatus struct {
	Code       int
	RetryAfter time.Duration
}

func (h *HTTPStatus) Error() string { return "receiver answered HTTP " + strconv.Itoa(h.Code) }

// ErrBodyTooLarge is what fn returns for a response body over its limit.
var ErrBodyTooLarge = errors.New("secrets: response body too large")

// classify maps fn's error to its class by typed inspection only; the first match wins (§4.7).
func classify(err error) *SendError {
	se := &SendError{inner: err}
	var hs *HTTPStatus
	var ne net.Error
	var dns *net.DNSError
	switch {
	case errors.As(err, &hs):
		se.Class, se.Status, se.RetryAfter = ClassHTTPStatus, hs.Code, hs.RetryAfter
		se.Detail = "receiver answered HTTP " + strconv.Itoa(hs.Code)
		return se
	case errors.Is(err, ErrBodyTooLarge):
		se.Class = ClassBodyTooLarge
	case errors.Is(err, context.Canceled):
		se.Class = ClassCanceled
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &ne) && ne.Timeout():
		se.Class = ClassTimeout
	case errors.As(err, &dns):
		se.Class = ClassDNS
	case errors.Is(err, syscall.ECONNREFUSED):
		se.Class = ClassConnectRefused
	case errors.Is(err, syscall.ECONNRESET), errors.Is(err, syscall.EPIPE), errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, io.EOF):
		se.Class = ClassConnectionReset
	case isTLS(err):
		se.Class = ClassTLS
	default:
		se.Class = ClassInternal
	}
	se.Detail = details[se.Class]
	return se
}

func isTLS(err error) bool {
	var cv *tls.CertificateVerificationError
	var ua x509.UnknownAuthorityError
	var hn x509.HostnameError
	var ci x509.CertificateInvalidError
	var rh tls.RecordHeaderError
	var al tls.AlertError
	return errors.As(err, &cv) || errors.As(err, &ua) || errors.As(err, &hn) || errors.As(err, &ci) ||
		errors.As(err, &rh) || errors.As(err, &al)
}

// Frames returns the caller's frames, one "function file:line" per line: for a send path's own
// recover, which must never log the panic value or a full goroutine dump.
func Frames() string { return frames(3) }

// frames formats the stack from skip (runtime.Callers' count) as "function file:line" lines. It
// reads program counters only: no argument words, registers or goroutine headers.
func frames(skip int) string {
	var pcs [64]uintptr
	n := runtime.Callers(skip, pcs[:])
	fr := runtime.CallersFrames(pcs[:n])
	var b strings.Builder
	for {
		f, more := fr.Next()
		if f.Function != "" {
			b.WriteString(f.Function)
			b.WriteByte(' ')
			b.WriteString(f.File)
			b.WriteByte(':')
			b.WriteString(strconv.Itoa(f.Line))
			b.WriteByte('\n')
		}
		if !more {
			break
		}
	}
	return b.String()
}

// Redact replaces each secret, raw, query- and path-escaped and in standard and URL-safe base64,
// with "[redacted]", then applies the log scrubber's patterns. Defence in depth only: the send
// path's errors never carry text (§4.7).
func Redact(text string, secrets [][]byte) string {
	for _, s := range secrets {
		if len(s) == 0 {
			continue
		}
		v := string(s)
		for _, form := range []string{v, url.QueryEscape(v), url.PathEscape(v),
			base64.StdEncoding.EncodeToString(s), base64.RawStdEncoding.EncodeToString(s),
			base64.URLEncoding.EncodeToString(s), base64.RawURLEncoding.EncodeToString(s)} {
			text = strings.ReplaceAll(text, form, redacted)
		}
	}
	return telemetry.ScrubText(text)
}

// ContentKind is how a test send reports the receiver's content type: a fixed kind, never the
// header's text (T16-028).
type ContentKind string

// The kinds.
const (
	ContentJSON  ContentKind = "json"
	ContentText  ContentKind = "text"
	ContentHTML  ContentKind = "html"
	ContentXML   ContentKind = "xml"
	ContentOther ContentKind = "other"
	ContentNone  ContentKind = "none"
)

// ContentKindOf maps a Content-Type header value to its kind: none when empty, other when it does
// not parse or is none of the named kinds.
func ContentKindOf(contentType string) ContentKind {
	if strings.TrimSpace(contentType) == "" {
		return ContentNone
	}
	mt, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		return ContentOther
	}
	switch {
	case mt == "application/json" || strings.HasSuffix(mt, "+json"):
		return ContentJSON
	case mt == "text/html" || mt == "application/xhtml+xml":
		return ContentHTML
	case mt == "application/xml" || mt == "text/xml" || strings.HasSuffix(mt, "+xml"):
		return ContentXML
	case mt == "text/plain":
		return ContentText
	default:
		return ContentOther
	}
}
