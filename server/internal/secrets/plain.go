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
	"os"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"encoding/base64"

	"github.com/digitalis-io/pulsus-dash/server/internal/telemetry"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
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

// The classes, in classify's order (oauth2_token after http_status).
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
	// ClassSMTPReply is an SMTP reply that failed a step, or a send the SMTP client stopped
	// locally (#574): Status is the reply code, 0 for a local stop.
	ClassSMTPReply SendClass = "smtp_reply"
	// ClassOAuth2Token is a failed OAuth2 token request of a webhook (#602, ADR-0085): Status is
	// the token endpoint's HTTP status, 0 when it was not reached; Reason names why.
	ClassOAuth2Token SendClass = "oauth2_token" // #nosec G101 -- a class name, not a credential
)

// ReceiverReason is a fixed token naming why a receiver refused a send (#574, T18-030): a Slack
// error token or a local SMTP stop. classify keeps it only when it is one of receiverReasons or a
// ticket's reason (IsTicketReason, #757).
type ReceiverReason string

// receiverReasons are the only reasons classify keeps: Slack's incoming-webhook error tokens, the
// SMTP client's local stops and the tokens below. Anything else, however token-shaped, is dropped inside UseAll.
var receiverReasons = map[ReceiverReason]bool{
	// Slack
	"invalid_payload": true, "invalid_blocks": true, "invalid_attachments": true, "no_text": true, "too_many_attachments": true,
	"invalid_token": true, "action_prohibited": true, "posting_to_general_channel_denied": true, "channel_not_found": true,
	"channel_is_archived": true, "no_service": true, "no_team": true, "team_disabled": true, "user_not_found": true,
	"rollup_error": true, "other": true,
	// SMTP, decided locally
	"starttls_unavailable": true, "auth_unavailable": true, "size_exceeded": true, "reply_too_large": true,
	// OAuth2 token requests (#602): RFC 6749 §5.2's error codes, the local decisions, the transport
	// classes of an endpoint not reached, and a receiver's 401 to a cached token (http_status).
	"invalid_request": true, "invalid_client": true, "invalid_grant": true, "unauthorized_client": true, "unsupported_grant_type": true,
	"invalid_scope": true, "token_response_invalid": true, "token_expired": true, "token_unreachable": true, "token_timeout": true,
	"token_dns": true, "token_connect_refused": true, "token_connection_reset": true, "token_tls": true, "token_rejected": true,
	// incident.io (#756): its 409, a concurrent update of the same alert.
	"conflict": true,
}

// tokenTransport are the classes a token endpoint not reached keeps as token_<class> (#602).
var tokenTransport = map[SendClass]bool{ClassTimeout: true, ClassDNS: true, ClassConnectRefused: true, ClassConnectionReset: true, ClassTLS: true}

// keepReason is r when it is one of receiverReasons or a ticket's reason, else "".
func keepReason(r ReceiverReason) ReceiverReason {
	if receiverReasons[r] || IsTicketReason(string(r)) {
		return r
	}
	return ""
}

// ReasonTicketNotClosed is the reason of a ticket that its receiver would not move to its closed state (#757).
const ReasonTicketNotClosed = "ticket_not_closed"

// ticketField is a field that a ticket_field reason may name: one of Jira's own or a custom field's id.
var ticketField = regexp.MustCompile(`\A(?:customfield_[0-9]{1,10}|assignee|components|description|duedate|environment|fixVersions|issuetype|labels|parent|` +
	`priority|project|reporter|security|summary|timetracking|versions)\z`)

// TicketField is the field that a ticket_field reason names (#757), and whether r is one.
func TicketField(r string) (string, bool) {
	f, ok := strings.CutPrefix(r, "ticket_field:")
	if !ok || !ticketField.MatchString(f) {
		return "", false
	}
	return f, true
}

// IsTicketReason reports whether r is a reason of a ticket (#757): ticket_not_closed or ticket_field:<f>.
func IsTicketReason(r string) bool {
	_, field := TicketField(r)
	return field || r == ReasonTicketNotClosed
}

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

// refusedDetail is the fixed text of an internal failure that is an egress refusal (#615).
const refusedDetail = "egress policy refused the receiver"

// Refuser is an error that refuses a send for a fixed, non-secret reason (the egress client's
// *egress.DeniedError). classify keeps the reason only when it is one of core.DeliveryRefusals.
type Refuser interface {
	error
	Refusal() string
}

// safeRefusal reports whether r is one of the six refusal reasons (core.DeliveryRefusals): any
// other value, however token-shaped, is dropped inside UseAll and never leaves it.
func safeRefusal(r string) bool { return core.ValidRefusal(r) }

// SendError is the only error Use and UseAll return for a failed fn. Error() is "send failed: "
// + Detail: fixed text plus at most one number and one receiver reason. It keeps nothing of fn's error: classify records
// only the class, the numbers and which of a few sentinel errors the chain held, so Is answers
// errors.Is(err, context.Canceled), context.DeadlineExceeded, os.ErrDeadlineExceeded and
// ErrBodyTooLarge, and As reaches only a copy of the *HTTPStatus numbers. It has no Unwrap, and
// every fmt verb prints only Class, Status, RetryAfter, Detail and Refusal. Logs and stored rows
// keep those and, for panics, Stack(). Refusal is set only for class internal, from a Refuser
// whose reason is one of core.DeliveryRefusals (#615); Detail is then the refusal's fixed text.
// Reason is a receiver reason of http_status, smtp_reply (#574) or oauth2_token (#602), kept only
// when it is one of receiverReasons; As also reaches a copy of an *SMTPReply.
type SendError struct {
	Class      SendClass
	Status     int           // http_status, smtp_reply and oauth2_token only
	RetryAfter time.Duration // http_status and oauth2_token only
	Detail     string        // fixed per class, never derived from fn's error text
	Refusal    string        // internal only: the egress refusal reason (#615), one of core.DeliveryRefusals
	Reason     ReceiverReason
	stack      string   // panics only: "function file:line" lines
	sentinels  sentinel // which sentinel errors fn's error matched
}

// sentinel is a set of the sentinel errors SendError.Is answers for.
type sentinel uint8

const (
	sentCanceled sentinel = 1 << iota
	sentDeadline
	sentOSDeadline
	sentBodyTooLarge
)

var sentinelErrors = []struct {
	bit sentinel
	err error
}{{sentCanceled, context.Canceled}, {sentDeadline, context.DeadlineExceeded},
	{sentOSDeadline, os.ErrDeadlineExceeded}, {sentBodyTooLarge, ErrBodyTooLarge}}

func (e *SendError) Error() string { return "send failed: " + e.Detail }

// Stack is the panic's frames, one "function file:line" per line ("" for a returned error).
func (e *SendError) Stack() string { return e.stack }

// Is reports whether fn's error matched target, for the sentinels recorded by classify.
func (e *SendError) Is(target error) bool {
	for _, s := range sentinelErrors {
		if target == s.err {
			return e.sentinels&s.bit != 0
		}
	}
	return false
}

// As fills a **HTTPStatus target with a copy of the status numbers and the kept reason, and a
// **SMTPReply target with the reply code and the kept reason; no other type is reachable.
func (e *SendError) As(target any) bool {
	switch t := target.(type) {
	case **HTTPStatus:
		if e.Class != ClassHTTPStatus {
			return false
		}
		*t = &HTTPStatus{Code: e.Status, RetryAfter: e.RetryAfter, Reason: e.Reason}
		return true
	case **SMTPReply:
		if e.Class != ClassSMTPReply {
			return false
		}
		*t = &SMTPReply{Code: e.Status, Reason: e.Reason}
		return true
	}
	return false
}

// GoString prints the safe fields only.
func (e *SendError) GoString() string {
	return fmt.Sprintf("&secrets.SendError{Class:%q, Status:%d, RetryAfter:%d, Detail:%q, Refusal:%q, Reason:%q}", string(e.Class), e.Status,
		int64(e.RetryAfter), e.Detail, e.Refusal, string(e.Reason))
}

// Format prints Error() for %v and %s, GoString for %#v and %+v, and the quoted or hex form of
// Error() for %q, %x and %X: never anything but the safe fields.
func (e *SendError) Format(f fmt.State, verb rune) {
	switch {
	case verb == 'v' && (f.Flag('#') || f.Flag('+')):
		_, _ = io.WriteString(f, e.GoString())
	case verb == 'q':
		_, _ = io.WriteString(f, strconv.Quote(e.Error()))
	case verb == 'x':
		_, _ = fmt.Fprintf(f, "%x", e.Error())
	case verb == 'X':
		_, _ = fmt.Fprintf(f, "%X", e.Error())
	default:
		_, _ = io.WriteString(f, e.Error())
	}
}

// HTTPStatus is what fn returns for a non-2xx answer: numbers only, no text.
type HTTPStatus struct {
	Code       int
	RetryAfter time.Duration
	Reason     ReceiverReason
}

func (h *HTTPStatus) Error() string { return "receiver answered HTTP " + strconv.Itoa(h.Code) }

// SMTPReply is what fn returns for an SMTP reply that failed a step (Code, the reply's three
// digits) or a send the client stopped itself (Code 0 and Reason): numbers and a token only.
type SMTPReply struct {
	Code   int
	Reason ReceiverReason
}

func (r *SMTPReply) Error() string {
	if r.Code == 0 {
		return "SMTP send stopped"
	}
	return "receiver answered SMTP " + strconv.Itoa(r.Code)
}

// TokenEndpoint is what a token request returns when it fails (#602): the token endpoint's HTTP
// status (0 when it was not reached), its Retry-After, a reason and, with Code 0, the transport
// error. It has no Unwrap: classify reads Cause's class only, and nothing of it leaves UseAll.
type TokenEndpoint struct {
	Code       int
	RetryAfter time.Duration
	Reason     ReceiverReason
	Cause      error
}

func (e *TokenEndpoint) Error() string {
	if e.Code == 0 {
		return "token endpoint unreachable"
	}
	return "token endpoint answered HTTP " + strconv.Itoa(e.Code)
}

// ErrBodyTooLarge is what fn returns for a response body over its limit.
var ErrBodyTooLarge = errors.New("secrets: response body too large")

// classify maps fn's error to its class by typed inspection only; the first match wins (§4.7).
func classify(err error) *SendError {
	se := &SendError{}
	for _, st := range sentinelErrors {
		if errors.Is(err, st.err) {
			se.sentinels |= st.bit
		}
	}
	var hs *HTTPStatus
	var te *TokenEndpoint
	var sr *SMTPReply
	var ne net.Error
	var dns *net.DNSError
	switch {
	case errors.As(err, &hs):
		se.Class, se.Status, se.RetryAfter, se.Reason = ClassHTTPStatus, hs.Code, hs.RetryAfter, keepReason(hs.Reason)
		se.Detail = "receiver answered HTTP " + strconv.Itoa(hs.Code)
		if se.Reason != "" {
			se.Detail += " (" + string(se.Reason) + ")"
		}
		return se
	case errors.As(err, &te):
		// A failed token request (#602): the endpoint's status and a listed reason, or, not
		// reached, token_<class> of its transport error for the five transport classes.
		se.Class, se.Status, se.RetryAfter = ClassOAuth2Token, max(te.Code, 0), te.RetryAfter
		if te.Code > 0 {
			se.Reason = keepReason(te.Reason)
			se.Detail = "token endpoint answered HTTP " + strconv.Itoa(te.Code)
		} else {
			se.Reason = "token_unreachable"
			if te.Cause != nil {
				if c := classify(te.Cause).Class; tokenTransport[c] {
					se.Reason = ReceiverReason("token_" + string(c))
				}
			}
			se.RetryAfter = 0
			se.Detail = "token endpoint unreachable"
		}
		if se.Reason != "" {
			se.Detail += " (" + string(se.Reason) + ")"
		}
		return se
	case errors.As(err, &sr):
		se.Class, se.Status = ClassSMTPReply, sr.Code
		if sr.Code != 0 {
			se.Detail = "receiver answered SMTP " + strconv.Itoa(sr.Code)
			return se
		}
		se.Reason, se.Detail = keepReason(sr.Reason), "SMTP send stopped"
		if se.Reason != "" {
			se.Detail += " (" + string(se.Reason) + ")"
		}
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
	var rf Refuser
	if se.Class == ClassInternal && errors.As(err, &rf) {
		if r := rf.Refusal(); safeRefusal(r) {
			se.Refusal, se.Detail = r, refusedDetail
		}
	}
	return se
}

func isTLS(err error) bool {
	var cv *tls.CertificateVerificationError
	var ua x509.UnknownAuthorityError
	var hn x509.HostnameError
	var ci x509.CertificateInvalidError
	var rh tls.RecordHeaderError
	var al tls.AlertError
	if errors.As(err, &cv) || errors.As(err, &ua) || errors.As(err, &hn) || errors.As(err, &ci) ||
		errors.As(err, &rh) || errors.As(err, &al) {
		return true
	}
	// A TLS alert over TCP (a protocol version the peer refuses, say) is crypto/tls's private alert
	// type inside a *net.OpError whose Op is "remote error" (received) or "local error" (sent).
	var oe *net.OpError
	return errors.As(err, &oe) && (oe.Op == "remote error" || oe.Op == "local error")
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
