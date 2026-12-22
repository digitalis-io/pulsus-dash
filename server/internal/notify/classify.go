package notify

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// Kind is how an attempt's outcome is handled (T16-014).
type Kind int

// The kinds.
const (
	KindOK Kind = iota
	KindRateLimited
	KindRetryable
	KindPermanent
)

// Outcome is a classified send: the kind, the secret store's class ("" for 2xx), the HTTP status,
// the receiver's Retry-After, whether the retry waits nothing (a send the drain cancelled), and
// the fixed error text ("" for 2xx).
type Outcome struct {
	Kind       Kind
	Class      secrets.SendClass
	Status     int
	RetryAfter time.Duration
	RetryNow   bool
	Error      string
	Refusal    string // the delivery refusal reason (core.DeliveryRefusals), "" when not refused (#615)
	// Reason is the kept receiver reason (secrets.SendError.Reason): a token request's, recorded
	// on the job (#602).
	Reason string
}

// RetryAfterBeyond is the Retry-After of a value too large to represent: beyond any lifetime.
const RetryAfterBeyond = 1000 * 24 * time.Hour

// internalText is the fixed text of an error that is not a SendError (the secret store's
// internal class text).
const internalText = "send failed: internal error during send"

// ParseRetryAfter parses a Retry-After value: integer seconds, or an HTTP-date minus the
// response's Date (now when there is none or it does not parse), rounded up to the second.
// Negative is 0; a value beyond RetryAfterBeyond is RetryAfterBeyond; ok is false when the value
// does not parse (it is then ignored).
func ParseRetryAfter(value, date string, now time.Time) (time.Duration, bool) {
	v := strings.TrimSpace(value)
	if v == "" {
		return 0, false
	}
	if digits := strings.TrimPrefix(v, "-"); digits != "" && strings.Trim(digits, "0123456789") == "" {
		if strings.HasPrefix(v, "-") {
			return 0, true
		}
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n > int64(RetryAfterBeyond/time.Second) {
			return RetryAfterBeyond, true
		}
		return time.Duration(n) * time.Second, true
	}
	at, err := http.ParseTime(v)
	if err != nil {
		return 0, false
	}
	ref := now
	if d, err := http.ParseTime(strings.TrimSpace(date)); err == nil {
		ref = d
	}
	d := at.Sub(ref)
	switch {
	case d < 0:
		return 0, true
	case d > RetryAfterBeyond:
		return RetryAfterBeyond, true
	}
	// Rounded up to the whole second: never earlier than the receiver asked.
	if r := d % time.Second; r != 0 {
		d += time.Second - r
	}
	return d, true
}

// Classify maps Send's error, after UseAll, to its Outcome (T16-014, plan §3.3). drained reports
// that the worker's drain cancelled the send: it is retried at once. An egress refusal keeps its
// reason, and a 3xx answer is refused as redirect (#615). An SMTP 4xx reply is retryable (#574).
func Classify(err error, drained bool) Outcome {
	if err == nil {
		return Outcome{Kind: KindOK}
	}
	var se *secrets.SendError
	if !errors.As(err, &se) {
		return Outcome{Kind: KindPermanent, Class: secrets.ClassInternal, Error: internalText}
	}
	o := Outcome{Kind: KindPermanent, Class: se.Class, Status: se.Status, RetryAfter: se.RetryAfter, Error: se.Error(), Reason: string(se.Reason)}
	if core.ValidRefusal(se.Refusal) {
		o.Refusal = se.Refusal
	}
	switch se.Class {
	case secrets.ClassHTTPStatus:
		switch c := se.Status; {
		case c >= 300 && c <= 399:
			o.Refusal = string(core.RefusalRedirect) // never followed (T18-021)
		case c == http.StatusTooManyRequests:
			o.Kind = KindRateLimited
		case c == http.StatusRequestTimeout, c == http.StatusTooEarly, c >= 500 && c <= 599:
			o.Kind = KindRetryable
		case c == http.StatusUnauthorized && se.Reason == "token_rejected":
			// A cached access token the receiver refused (#602): dropped, and retried with a new one.
			o.Kind = KindRetryable
		case c == http.StatusConflict && se.Reason == "conflict":
			// incident.io's concurrent update (#756); any other receiver's 409 is permanent.
			o.Kind = KindRetryable
		}
	case secrets.ClassOAuth2Token:
		// A failed token request (#602 §4, ADR-0085): the token endpoint's 429 with its
		// Retry-After; 408, 425, 5xx, an expired token and every endpoint not reached but for a
		// TLS failure are transient; anything else (an invalid answer, 3xx, 4xx) is permanent.
		switch c := se.Status; {
		case c == http.StatusTooManyRequests:
			o.Kind = KindRateLimited
		case c == http.StatusRequestTimeout, c == http.StatusTooEarly, c >= 500 && c <= 599, se.Reason == "token_expired",
			c == 0 && se.Reason != "token_tls":
			o.Kind = KindRetryable
		}
	case secrets.ClassSMTPReply:
		// A 4xx reply is transient (no Retry-After in SMTP); a 5xx reply and a send the client
		// stopped itself (code 0) are permanent (#574 §4.4).
		if se.Status >= 400 && se.Status <= 499 {
			o.Kind = KindRetryable
		}
	case secrets.ClassTimeout, secrets.ClassDNS, secrets.ClassConnectRefused, secrets.ClassConnectionReset:
		o.Kind = KindRetryable
	case secrets.ClassCanceled:
		o.Kind, o.RetryNow = KindRetryable, drained
	}
	return o
}

// RowStatus is the attempt row's status for an outcome: exhausted is true when no retry follows
// a retryable outcome; a test job's final row is test.
func RowStatus(o Outcome, exhausted, test bool) string {
	switch {
	case test:
		return "test"
	case o.Kind == KindOK:
		return "delivered"
	case o.Kind == KindRateLimited && !exhausted:
		return "rate_limited"
	case o.Kind == KindRetryable && !exhausted:
		return "retrying"
	default:
		return "failed"
	}
}

// bodyRefused reports whether the receiver refused the message for its content or its size (#790), so that it may
// take another one: an answer of the receiver itself, never of a token endpoint.
func bodyRefused(o Outcome) bool {
	switch o.Class {
	case secrets.ClassHTTPStatus:
		return o.Status == http.StatusBadRequest || o.Status == http.StatusRequestEntityTooLarge || o.Status == http.StatusUnprocessableEntity
	case secrets.ClassSMTPReply:
		return o.Status == 552 || o.Status == 554 || (o.Status == 0 && o.Reason == "size_exceeded")
	}
	return false
}
