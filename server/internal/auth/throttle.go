package auth

import (
	"crypto/sha256"
	"net/netip"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// limit is how one counter holds back after free failures. With a window nothing passes until the window, which the first
// failure opens, ends. With a hold nothing passes for that long from the last of them on. Else the wait doubles from 1 s
// to 5 min. Without a window the failures are forgotten 15 min after the last one: with the hold of 15 min, as it ends.
type limit struct {
	free         int64
	window, hold time.Duration
}

var (
	limitAccountAddress = limit{free: 3, hold: 15 * time.Minute}
	limitDevice         = limit{free: 10}
	limitAddress        = limit{free: 30, window: 15 * time.Minute}
	limitAccount        = limit{free: 100, window: time.Hour}
)

const (
	maxBackoff    = 5 * time.Minute
	forgetBackoff = 15 * time.Minute
	// undecidedWait is the wait while the attempts that set a hold aren't all known to have failed, undecidedFor how long that can last: an
	// attempt that waits for its places and the database has ended by then, or its server has.
	undecidedWait, undecidedFor = time.Second, 10 * time.Second
)

// after is the wait that follows the nth failure.
func (l limit) after(n int64) time.Duration {
	switch {
	case l.window > 0 || n < l.free:
		return 0
	case l.hold > 0:
		return l.hold
	case n-l.free >= 9: // 2^9 s is past maxBackoff
		return maxBackoff
	}
	return min(time.Second<<(n-l.free), maxBackoff)
}

// current is c without what is forgotten by now.
func (l limit) current(c store.FailureCounter, now time.Time) store.FailureCounter {
	forgotten := !now.Before(c.First.Add(l.window))
	if l.window == 0 {
		forgotten = !now.Before(c.Next.Add(forgetBackoff - l.after(c.Failures)))
	}
	if c.Failures <= 0 || forgotten {
		c.Failures, c.First, c.Next = 0, now, now
	}
	return c
}

// wait is how long the next attempt has to wait; 0 lets it pass.
func (l limit) wait(c store.FailureCounter, now time.Time) time.Duration {
	c = l.current(c, now)
	if l.window > 0 && c.Failures < l.free {
		return 0
	}
	return max(0, c.Next.Sub(now))
}

// count adds an attempt.
func (l limit) count(c store.FailureCounter, now time.Time) store.FailureCounter {
	c = l.current(c, now)
	c.Failures++
	c.Next = now.Add(l.after(c.Failures))
	if l.window > 0 {
		c.Next = c.First.Add(l.window)
	}
	return c
}

// takeBack removes one attempt counted at at. The wait it set goes too, unless a later attempt has set its own. A hold goes
// whichever of its attempts is taken back, since too few are left for it.
func (l limit) takeBack(c, counted store.FailureCounter, at time.Time) store.FailureCounter {
	if c.Failures <= 0 || !c.First.Equal(counted.First) { // forgotten or cleared since
		return c
	}
	c.Failures--
	switch {
	case l.hold > 0:
		c.Next = c.Next.Add(l.after(c.Failures) - l.after(c.Failures+1))
	case l.window == 0 && c.Next.Equal(counted.Next):
		c.Next = at
	}
	return c
}

// sum hashes the parts of a counter's key. The kind keeps the keys of the counters apart, the 0 the parts.
func sum(kind string, parts ...string) [32]byte {
	h := sha256.New()
	h.Write([]byte(kind))
	for _, p := range parts {
		h.Write([]byte{0})
		h.Write([]byte(p))
	}
	return [32]byte(h.Sum(nil))
}

// accountKey names all counters of one account, whether it exists or not.
func accountKey(email string) [32]byte { return sum("account", email) }

// counted is one counter of an attempt: its limit, and whether a success clears it whole. A counter with a hold counts attempts before
// they are decided; the one behind it, with failed, counts those of them that did fail, and has the same First.
type counted struct {
	limit
	store.FailureCounter
	clears, failed bool
}

// holds is the wait of a hold that is set for wait: a short one while the attempts that set it may still turn out right.
func (l limit) holds(wait time.Duration, c, failed store.FailureCounter, now time.Time) time.Duration {
	stands := failed.Failures >= l.free && failed.First.Equal(c.First)
	if stands || !now.Before(c.Next.Add(undecidedFor-l.hold)) {
		return wait
	}
	return min(wait, undecidedWait)
}

// countersOf are the counters that an attempt is held to: on a known device only the device's.
func countersOf(email string, addr netip.Addr, device *[32]byte) []counted {
	account := accountKey(email)
	if device != nil {
		return []counted{{limit: limitDevice, FailureCounter: store.FailureCounter{Key: sum("device", email, string(device[:])), Account: account[:]}, clears: true}}
	}
	a := addressKey(addr)
	return []counted{
		{limit: limitAccountAddress, FailureCounter: store.FailureCounter{Key: sum("account-address", email, a), Account: account[:]}, clears: true},
		{FailureCounter: store.FailureCounter{Key: sum("account-address-failed", email, a), Account: account[:]}, clears: true, failed: true},
		{limit: limitAddress, FailureCounter: store.FailureCounter{Key: sum("address", a)}},
		{limit: limitAccount, FailureCounter: store.FailureCounter{Key: sum("account-total", email), Account: account[:]}},
	}
}
