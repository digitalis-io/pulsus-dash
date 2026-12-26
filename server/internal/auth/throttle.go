package auth

import (
	"net/netip"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// limit is how one counter holds back: with window 0 the wait doubles from 1 s to 5 min after free failures and
// is forgotten 15 min after the last one; else nothing passes after free failures until the window ends.
type limit struct {
	free   int64
	window time.Duration
}

var (
	limitAccountAddress = limit{free: 5}
	limitDevice         = limit{free: 10}
	limitAddress        = limit{free: 30, window: 15 * time.Minute}
	limitAccount        = limit{free: 100, window: time.Hour}
)

const (
	maxBackoff    = 5 * time.Minute
	forgetBackoff = 15 * time.Minute
)

// after is the wait that follows the nth failure.
func (l limit) after(n int64) time.Duration { return *new(time.Duration) }

// current is c without what is forgotten by now.
func (l limit) current(c store.FailureCounter, now time.Time) store.FailureCounter {
	return *new(store.FailureCounter)
}

// wait is how long the next attempt has to wait; 0 lets it pass.
func (l limit) wait(c store.FailureCounter, now time.Time) time.Duration { return *new(time.Duration) }

// count adds an attempt.
func (l limit) count(c store.FailureCounter, now time.Time) store.FailureCounter {
	return *new(store.FailureCounter)
}

// takeBack removes one attempt counted at at. The wait it set goes too, unless a later attempt has set its own.
func (l limit) takeBack(c, counted store.FailureCounter, at time.Time) store.FailureCounter {
	return *new(store.FailureCounter)
}

// sum hashes the parts of a counter's key. The kind keeps the keys of the four counters apart, the 0 the parts.
func sum(kind string, parts ...string) [32]byte { return *new([32]byte) }

// accountKey names all counters of one account, whether it exists or not.
func accountKey(email string) [32]byte { return *new([32]byte) }

// counted is one counter of an attempt: its limit, and whether a success clears it whole.
type counted struct {
	limit
	store.FailureCounter
	clears bool
}

// countersOf are the counters that an attempt is held to: on a known device only the device's.
func countersOf(email string, addr netip.Addr, device *[32]byte) []counted { return *new([]counted) }
