package lease

import (
	"sync"
	"time"
)

// Sample is one clock_timestamp() reading: Sent and Received are the local wall times around the
// statement, PG is the Postgres clock.
type Sample struct{ Sent, Received, PG time.Time }

// PGClock is the Postgres clock as seen from this process (ADR-0073 §7): the local wall clock
// plus the offset of the best recent sample. Tick times use it, so every replica computes the same
// grid whatever its own clock says.
type PGClock struct {
	now    func() time.Time
	mu     sync.Mutex
	offset time.Duration
}

func newPGClock(now func() time.Time) *PGClock { return &PGClock{now: now} }

// Observe keeps the lowest-RTT sample whose RTT is at most MaxSampleRTT: offset = PG − midpoint
// of Sent and Received, on wall times (monotonic readings stripped). When no sample qualifies the
// offset is unchanged. A lease statement's now() is never used: it is the transaction start and
// can precede a lock wait.
func (c *PGClock) Observe(samples []Sample) {
	best := -1
	var bestRTT time.Duration
	for i, s := range samples {
		rtt := s.Received.Round(0).Sub(s.Sent.Round(0))
		if rtt < 0 || rtt > MaxSampleRTT || s.PG.IsZero() {
			continue
		}
		if best < 0 || rtt < bestRTT {
			best, bestRTT = i, rtt
		}
	}
	if best < 0 {
		return
	}
	s := samples[best]
	mid := s.Sent.Round(0).Add(bestRTT / 2)
	off := s.PG.Round(0).Sub(mid)
	c.mu.Lock()
	c.offset = off
	c.mu.Unlock()
}

// Offset returns the current offset of the Postgres clock from the local wall clock.
func (c *PGClock) Offset() time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.offset
}

// Now returns the Postgres time: the local wall clock plus Offset.
func (c *PGClock) Now() time.Time { return c.now().Add(c.Offset()) }

// TickAt returns ⌊t/interval⌋·interval, in whole milliseconds since the epoch.
func TickAt(t time.Time, interval time.Duration) time.Time {
	ms, iv := t.UnixMilli(), interval.Milliseconds()
	if iv <= 0 {
		return time.UnixMilli(ms)
	}
	q := ms / iv
	if ms%iv < 0 {
		q--
	}
	return time.UnixMilli(q * iv)
}
