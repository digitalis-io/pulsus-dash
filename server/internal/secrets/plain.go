package secrets

import (
	"errors"
	"time"
)

type Plain struct{ p *[]byte }

func newPlain(b []byte) Plain                             { return Plain{p: &b} }
func (p Plain) Use(fn func(b []byte) error) error         { return nil }
func UseAll(ps []Plain, fn func(bs [][]byte) error) error { return nil }
func Redact(text string, secrets [][]byte) string         { return text }

type SendClass string

const (
	ClassTimeout        SendClass = "timeout"
	ClassCanceled       SendClass = "canceled"
	ClassDNS            SendClass = "dns"
	ClassConnectRefused SendClass = "connect_refused"
	ClassTLS            SendClass = "tls"
	ClassHTTPStatus     SendClass = "http_status"
	ClassBodyTooLarge   SendClass = "body_too_large"
	ClassInternal       SendClass = "internal"
)

type SendError struct {
	Class      SendClass
	Status     int
	RetryAfter time.Duration
	Detail     string
	inner      error
	stack      string
}

func (e *SendError) Error() string { return "" }
func (e *SendError) Stack() string { return e.stack }
func Frames() string               { return "" }

type HTTPStatus struct {
	Code       int
	RetryAfter time.Duration
}

func (h *HTTPStatus) Error() string { return "" }

var ErrBodyTooLarge = errors.New("secrets: response body too large")

const ClassConnectionReset SendClass = "connection_reset"

type ContentKind string

const (
	ContentJSON  ContentKind = "json"
	ContentText  ContentKind = "text"
	ContentHTML  ContentKind = "html"
	ContentXML   ContentKind = "xml"
	ContentOther ContentKind = "other"
	ContentNone  ContentKind = "none"
)

func ContentKindOf(contentType string) ContentKind { return "" }
func (p Plain) String() string                     { return "" }
func (p Plain) GoString() string                   { return "" }
func (p Plain) MarshalText() ([]byte, error)       { return nil, nil }
