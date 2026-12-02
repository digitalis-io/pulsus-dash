package eval

import (
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// offsetOf is the rule's offset within its interval: xxh3(id) mod interval, in whole ms.
func offsetOf(id uuid.UUID, interval time.Duration) time.Duration { return 0 }

// dueTick returns the tick to evaluate at now (zero when none) and the missed range before it
// (nil when none; its Reason is left to the caller).
func dueTick(now time.Time, offset, interval time.Duration, lastDone time.Time) (time.Time, *core.MissedRange) {
	return time.Time{}, nil
}
