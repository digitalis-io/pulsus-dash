package incidents

import (
	"time"

	"github.com/google/uuid"
)

// Settle splits the held and the newly read events by the watermark (§4.1). A fresh event at or
// before w is late; the others are held. The new watermark w2 is max(w, H − L) when the read was
// full (H the newest event time), else max(w, now − L); the held events at or before w2 are due,
// the rest are kept. late, due and keep are in Less order.
func Settle(w time.Time, pending, fresh []Event, full bool, now time.Time) (late, due, keep []Event, w2 time.Time) {
	return nil, nil, nil, w
}

// ApplyDeletions drops every Enter of a deleted rule r at or after its deletion time D_r, and adds
// Delete{r, D_r} for every rule whose D_r is at or before w2.
func ApplyDeletions(evs []Event, dels map[uuid.UUID]time.Time, w2 time.Time) []Event {
	return evs
}
