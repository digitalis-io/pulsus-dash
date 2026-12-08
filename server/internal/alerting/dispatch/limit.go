package dispatch

import (
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// The limiter (#633 §3.5) is notify's: the worker's send log uses it too, and notify cannot import
// this package. These are its names here.

// RateLimit is one limit (notify.RateLimit): at most Count tokens per Interval.
type RateLimit = notify.RateLimit

// Take is notify.Take: the log at now, whether a token was taken, and when the next one returns.
func Take(log []time.Time, now time.Time, rl RateLimit) ([]time.Time, bool, time.Time) {
	return notify.Take(log, now, rl)
}
