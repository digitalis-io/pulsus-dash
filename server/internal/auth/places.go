package auth

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

const (
	// maxPlaces bounds each kind of question below, whatever the pool's size.
	maxPlaces = 8
	// attemptsWaiting is how many sign-ins may wait for a connection; the next is refused at once.
	attemptsWaiting = 64
	placeWait       = 3 * time.Second
	// deviceWaiting is how many attempts may wait behind another of the same person on the same known browser.
	deviceWaiting = 2
	// accountAttempts and accountWaiting bound the attempts of one person on known browsers, whichever they are.
	accountAttempts = 2
	accountWaiting  = 8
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
	p := placesOf(int(min(max(pool/4, 1), maxPlaces)))
	p.most = most
	return p
}

// placesOf is n places, for which any number may wait.
func placesOf(n int) *places { return &places{c: make(chan struct{}, n)} }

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
	each int32 // places in one lane
	most int64 // who may wait in one; 0 is no bound
	mu   sync.Mutex
	m    map[laneKey]*lane
}

type laneKey struct {
	address string // or a browser's hash with an e-mail, or an e-mail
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
func (l *lanes) do(ctx context.Context, k laneKey, f func() error) error {
	l.mu.Lock()
	x := l.m[k]
	if x == nil {
		x = &lane{places: &places{c: make(chan struct{}, l.each), most: l.most}}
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
	return x.do(ctx, false, f)
}

// askAgain is how long a refusal is remembered at most. It is short because a count can be taken back or cleared
// meanwhile, on another node too; it is long enough that a client which goes on trying costs the database next to
// nothing.
const askAgain = 5 * time.Second

// maxRefusals bounds the memory of a process. Each entry has cost a transaction, so it isn't reached in practice.
const maxRefusals = 20_000

// refusals remember which counters let nothing pass, so that the next attempt they hold gets its 429 from memory and
// takes no place. A refused attempt counts nothing, so without them a client with many addresses could keep all
// places busy with attempts that are refused, and never use up an address.
type refusals struct {
	now func() time.Time
	mu  sync.Mutex
	m   map[[32]byte]refusal
}

type refusal struct{ until, ask time.Time }

// accounts are the users whose e-mail an attempt was for, by accountKey, so that an attempt that is refused without asking the database is said to be for them. An e-mail that
// nobody has isn't kept, so there are no more than users. An e-mail never goes to another user.
type accounts struct {
	mu sync.Mutex
	m  map[[32]byte]uuid.UUID
}

func (a *accounts) found(email string, user uuid.UUID) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.m[accountKey(email)] = user
}

// of is uuid.Nil for an e-mail that nobody has, or that no attempt here has looked up.
func (a *accounts) of(email string) uuid.UUID {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.m[accountKey(email)]
}

// add notes that the counter lets nothing pass for wait.
func (r *refusals) add(key [32]byte, wait time.Duration) {
	now := r.now()
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.m) >= maxRefusals {
		for k, x := range r.m {
			if !now.Before(x.ask) {
				delete(r.m, k)
			}
		}
		if len(r.m) >= maxRefusals {
			return
		}
	}
	r.m[key] = refusal{until: now.Add(wait), ask: now.Add(min(wait, askAgain))}
}

// wait is how long the counters are known to let nothing pass; 0 when the database has to be asked.
func (r *refusals) wait(counters []counted) time.Duration {
	now := r.now()
	r.mu.Lock()
	defer r.mu.Unlock()
	var wait time.Duration
	for _, c := range counters {
		x, ok := r.m[c.Key]
		if ok && !now.Before(x.ask) {
			delete(r.m, c.Key)
			ok = false
		}
		if ok {
			wait = max(wait, x.until.Sub(now))
		}
	}
	return wait
}

func (l *lanes) size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.m)
}
