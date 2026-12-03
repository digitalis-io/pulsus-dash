package notify

import (
	"time"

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

// Outcome is a classified send: the kind, #571's class ("" for 2xx), the HTTP status, the
// receiver's Retry-After, whether the retry waits nothing (a send the drain cancelled), and the
// fixed error text ("" for 2xx).
type Outcome struct {
	Kind       Kind
	Class      secrets.SendClass
	Status     int
	RetryAfter time.Duration
	RetryNow   bool
	Error      string
}

// RetryAfterBeyond is the Retry-After of a value too large to represent: beyond any lifetime.
const RetryAfterBeyond = 1000 * 24 * time.Hour

// ParseRetryAfter parses a Retry-After value: integer seconds, or an HTTP-date minus the
// response's Date (now when there is none). Negative is 0; ok is false when it does not parse.
func ParseRetryAfter(value, date string, now time.Time) (time.Duration, bool) { return 0, false }

// Classify maps Send's error, after UseAll, to its Outcome. drained reports that the worker's
// drain cancelled the send.
func Classify(err error, drained bool) Outcome { return Outcome{Kind: -1} }

// RowStatus is the attempt row's status for an outcome: exhausted is true when no retry follows
// a retryable outcome; test jobs write test.
func RowStatus(o Outcome, exhausted, test bool) string { return "" }
