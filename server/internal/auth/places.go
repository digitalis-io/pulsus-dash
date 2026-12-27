package auth

import (
	"context"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// maxPlaces bounds each kind of question below, whatever the pool's size.
	maxPlaces = 8
	// attemptsWaiting is how many sign-ins may wait for a connection; the next is refused at once.
	attemptsWaiting = 64
	placeWait       = 3 * time.Second
)

// places bounds the connections that people who aren't signed in can hold at once. Boards and the evaluation of
// alert rules take theirs from the same pool, and anyone can send sign-ins and made-up cookies. Sign-ins have
// one set, look-ups of sessions another, a quarter of the pool each: the rest is never theirs.
type places struct {
	c       chan struct{}
	waiting atomic.Int64
	most    int64 // how many may wait; 0 is no bound
}

func newPlaces(pool int32, most int64) *places {
	return &places{c: make(chan struct{}, min(max(pool/4, 1), maxPlaces)), most: most}
}

// do runs f with a place, or returns ErrBusy (or ctx's error) without running it. finishing is for an attempt that
// is already under way: it waits however many wait, since its count has to be settled.
func (p *places) do(ctx context.Context, finishing bool, f func() error) error {
	select {
	case p.c <- struct{}{}:
	default:
		if err := p.queue(ctx, finishing); err != nil {
			return err
		}
	}
	defer func() { <-p.c }()
	return f()
}

func (p *places) queue(ctx context.Context, finishing bool) error {
	defer p.waiting.Add(-1)
	if n := p.waiting.Add(1); p.most > 0 && n > p.most && !finishing {
		return ErrBusy
	}
	t := time.NewTimer(placeWait)
	defer t.Stop()
	select {
	case p.c <- struct{}{}:
		return nil
	case <-t.C:
		return ErrBusy
	case <-ctx.Done():
		return ctx.Err()
	}
}

// lanes bound the attempts under way of one address before they wait for one of the shared places, so that a client
// that holds many connections, refused or not, never has all the places. An address has two lanes: attempts that
// come with the cookie of a known browser, true or made up, don't wait behind those without. However many wait in a
// lane, they hold nothing but their own connections, and each turn is short: so they wait, for placeWait at most,
// and a known browser behind the same address gets its turn too.
type lanes struct {
	each int32 // an address's places in one lane
	mu   sync.Mutex
	m    map[laneKey]*lane
}

type laneKey struct {
	address string
	device  bool
}

type lane struct {
	*places
	users int // who runs or waits; at 0 the lane is forgotten
}

func newLanes(shared *places) *lanes {
	return &lanes{each: int32(max(cap(shared.c)/4, 1)), m: map[laneKey]*lane{}} // #nosec G115 -- maxPlaces at most
}

// do runs f in the lane, or returns ErrBusy (or ctx's error) without running it.
func (l *lanes) do(ctx context.Context, addr netip.Addr, device bool, f func() error) error {
	k := laneKey{addressKey(addr), device}
	l.mu.Lock()
	x := l.m[k]
	if x == nil {
		x = &lane{places: &places{c: make(chan struct{}, l.each)}}
		l.m[k] = x
	}
	x.users++
	l.mu.Unlock()
	defer func() {
		l.mu.Lock()
		if x.users--; x.users == 0 {
			delete(l.m, k)
		}
		l.mu.Unlock()
	}()
	return x.places.do(ctx, false, f)
}

func (l *lanes) size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.m)
}
