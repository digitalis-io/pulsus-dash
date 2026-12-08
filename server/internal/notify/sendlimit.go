package notify

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// RateLimit is one limit (#633, T16-015): at most Count tokens per Interval.
type RateLimit struct {
	Count    int
	Interval time.Duration
}

// Take is the token log of one limit at now (stub).
func Take(log []time.Time, now time.Time, rl RateLimit) (out []time.Time, ok bool, next time.Time) {
	return log, false, time.Time{}
}

// TakeAll takes one token from every log of lim (stub).
func TakeAll(ctx context.Context, tx *store.OrgTx, lim map[string]RateLimit, now time.Time, fence int64, probe bool) (bool, time.Time, error) {
	return false, time.Time{}, nil
}

// Limits are the logs of one integration (stub).
func Limits(prefix string, cp uuid.UUID, uid string, rl *core.ContactPointRateLimit, host string, hosts map[string]RateLimit) map[string]RateLimit {
	return nil
}
