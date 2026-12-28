package auth

import (
	"context"
	"errors"
	"strconv"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

const (
	// freshFor is how long an answer about a session or a token is used without asking again: within it, a sign-out, a
	// revocation, a disabling or a new role on another node holds here too.
	freshFor = 2 * time.Second
	// staleFor is how long the last answer is used while the database doesn't answer.
	staleFor = time.Minute
	// retryAfter is the pause between two questions the database didn't answer.
	retryAfter = time.Second
	// dbTimeout bounds one question, from when it has its place.
	dbTimeout = 2 * time.Second
)

// errUnknown: the database answered, and nobody has it.
var errUnknown = errors.New("auth: unknown")

// memory is what the process knows about hashed ids, of sessions or of tokens. One question is in flight for each.
//
// The old answer is used for a minute only while the database was asked and didn't answer. A question that got no turn says
// nothing of the database: then there is no answer (ErrBusy). Otherwise whoever sends enough made-up ids could keep an
// ended one alive.
type memory[V any] struct {
	now  func() time.Time
	warn func(ctx context.Context, what string, err error)
	what string // for the log
	// look asks the database, within ctx. until is when what it found ends by itself.
	look func(ctx context.Context, hash [32]byte) (v V, until time.Time, found bool, err error)
	// after runs behind an answer in the same place; nil for nothing.
	after  func(ctx context.Context, hash [32]byte, v V)
	turns  *turns
	flight singleflight.Group

	mu     sync.Mutex
	m      map[[32]byte]remembered[V]
	gen    uint64    // counts the drops: an answer asked for before one is neither used nor kept after it
	failed time.Time // the last question that wasn't answered
}

type remembered[V any] struct {
	v     V
	until time.Time
	at    time.Time // when the question was asked
}

// turns are the places of the questions. Asking again about what is remembered has places of its own, which first look-ups
// can't take: anybody can send made-up ids, nobody can have them remembered.
type turns struct{ first, again *places }

// newTurns gives first look-ups n places and further ones again beside them.
func newTurns(n, again int) *turns {
	return &turns{first: placesOf(n), again: placesOf(again)}
}

// ask runs f in a place: of the first ones, or, for something remembered, in whichever is free.
func (t *turns) ask(ctx context.Context, known bool, f func() error) error {
	if !known {
		return t.first.do(ctx, false, f)
	}
	select {
	case t.first.c <- struct{}{}:
		defer func() { <-t.first.c }()
		return f()
	default:
	}
	return t.again.do(ctx, false, f)
}

func newMemory[V any](now func() time.Time, what string, warn func(context.Context, string, error), t *turns,
	look func(context.Context, [32]byte) (V, time.Time, bool, error), after func(context.Context, [32]byte, V)) *memory[V] {
	return &memory[V]{now: now, what: what, warn: warn, turns: t, look: look, after: after, m: map[[32]byte]remembered[V]{}}
}

// get answers from memory or asks. first, if not nil, runs a first look-up: it may hold it back or refuse it. The errors are
// errUnknown, ErrUnavailable when the database doesn't answer and hasn't in the last minute, ErrBusy without a turn, and
// first's.
func (c *memory[V]) get(ctx context.Context, hash [32]byte, first func(ctx context.Context, ask func() error) error) (V, error) {
	var none V
	c.mu.Lock()
	now, gen := c.now(), c.gen
	e, have := c.m[hash]
	down := !c.failed.IsZero() && now.Sub(c.failed) < retryAfter
	c.mu.Unlock()
	if have && now.Sub(e.at) < freshFor && now.Before(e.until) {
		return e.v, nil
	}
	if !down {
		// The key holds the generation, so nobody who asks after a drop shares an answer from before it.
		v, err, _ := c.flight.Do(string(hash[:])+strconv.FormatUint(gen, 10), func() (any, error) { return c.ask(ctx, hash, gen, have, first) })
		if err == nil {
			return v.(V), nil
		}
		if !errors.Is(err, ErrUnavailable) {
			return none, err
		}
	}
	// Look again: it may have been dropped here since, and the question took its time.
	c.mu.Lock()
	defer c.mu.Unlock()
	now = c.now()
	if e, have = c.m[hash]; have && now.Sub(e.at) < staleFor && now.Before(e.until) {
		return e.v, nil
	}
	return none, ErrUnavailable
}

// ask asks the database and remembers the answer. It runs for everyone who waits, so it doesn't end with the request that
// started it.
func (c *memory[V]) ask(ctx context.Context, hash [32]byte, gen uint64, known bool, first func(context.Context, func() error) error) (any, error) {
	ctx = context.WithoutCancel(ctx)
	var out V
	question := func() error {
		asked := c.now()
		// The time counts from here: what the wait for a place took isn't the database's.
		qctx, cancel := context.WithTimeout(ctx, dbTimeout)
		defer cancel()
		v, until, found, err := c.look(qctx, hash)
		c.mu.Lock()
		switch {
		case err != nil:
			c.failed = c.now()
		case !found:
			c.failed = time.Time{}
			delete(c.m, hash)
		default:
			c.failed = time.Time{}
			if c.gen == gen {
				c.m[hash] = remembered[V]{v: v, until: until, at: asked}
			}
		}
		c.mu.Unlock()
		switch {
		case err != nil:
			c.warn(ctx, c.what, err)
			return ErrUnavailable
		case !found:
			return errUnknown
		}
		out = v
		if c.after != nil {
			c.after(qctx, hash, v)
		}
		return nil
	}
	turn := func() error { return c.turns.ask(ctx, known, question) }
	var err error
	if known || first == nil {
		err = turn()
	} else {
		err = first(ctx, turn)
	}
	return out, err
}

// drop forgets one that ended here.
func (c *memory[V]) drop(hash [32]byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gen++
	delete(c.m, hash)
}

// dropIf forgets all of which gone is true, because of a change here.
func (c *memory[V]) dropIf(gone func(V) bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gen++
	for h, e := range c.m {
		if gone(e.v) {
			delete(c.m, h)
		}
	}
}

// sweep forgets what is too old to be used.
func (c *memory[V]) sweep() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for h, e := range c.m {
		if c.now().Sub(e.at) >= staleFor {
			delete(c.m, h)
		}
	}
}
