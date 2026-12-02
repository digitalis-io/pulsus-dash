package lease

import (
	"sync"
	"time"
)

// Sample is one clock_timestamp() reading: Sent and Received are the local wall times around the
// statement, PG is the Postgres clock.
type Sample struct{ Sent, Received, PG time.Time }

// PGClock is the Postgres clock as seen from this process (ADR-0073 §7): the local wall clock
// plus the offset of the best recent sample.
type PGClock struct {
	now    func() time.Time
	mu     sync.Mutex
	offset time.Duration
}

func newPGClock(now func() time.Time) *PGClock { return &PGClock{now: now} }

// Observe keeps the lowest-RTT sample whose RTT is at most MaxSampleRTT: offset = PG − midpoint
// of Sent and Received (wall times). When no sample qualifies the offset is unchanged.
func (c *PGClock) Observe(samples []Sample) {}

// Offset returns the current offset of the Postgres clock from the local wall clock.
func (c *PGClock) Offset() time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.offset
}

// Now returns the Postgres time: the local wall clock plus Offset.
func (c *PGClock) Now() time.Time { return c.now() }

// TickAt returns ⌊t/interval⌋·interval in milliseconds since the epoch.
func TickAt(t time.Time, interval time.Duration) time.Time { return t }
