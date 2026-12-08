package dispatch

import (
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// RateLimit is one limit (notify.RateLimit).
type RateLimit = notify.RateLimit

// Take is notify.Take.
func Take(log []time.Time, now time.Time, rl RateLimit) ([]time.Time, bool, time.Time) {
	return notify.Take(log, now, rl)
}

// scheduleMatch reports whether an email digest of severities sev takes n (stub).
func scheduleMatch(n *notify.Notification, sev []string) bool { return false }

// DigestKey is a digest's key (stub).
func DigestKey(org core.OrgID, digest uuid.UUID) [32]byte { return [32]byte{} }
