package auth

import (
	"context"
	"errors"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"golang.org/x/sync/singleflight"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Session is a live session and its user.
type Session struct {
	User              uuid.UUID
	Name, Email, Role string
}

// Principal is the user as a request's caller; its id is the user's.
func (s *Session) Principal() core.Principal {
	return core.Principal{ID: s.User.String(), Name: s.Name, Email: s.Email, Role: s.Role}
}

// Actor is the user as the author of a write.
func (s *Session) Actor() core.Actor {
	return core.Actor{Kind: core.ActorUser, ID: s.User, Name: s.Name}
}

const (
	// switchEvery is how often Watch reads the switch.
	switchEvery = time.Second
	// freshFor is how long an answer about a session is used without asking again: within it, a
	// sign-out, a disabling or a new role on another node holds here too.
	freshFor = 2 * time.Second
	// staleFor is how long a session is taken for live while the database doesn't answer.
	staleFor = time.Minute
	// retryAfter is the pause between two questions the database didn't answer.
	retryAfter = time.Second
	// dbTimeout bounds one question.
	dbTimeout = 2 * time.Second
)

type entry struct {
	s        Session
	absolute time.Time
	at       time.Time // when the question was asked
}

// cache holds what the process knows about sessions and the switch. One question is in flight for each session.
type cache struct {
	db      *store.Db
	org     core.OrgID
	lookups *places
	now     func() time.Time
	warn    func(ctx context.Context, what string, err error)
	flight  singleflight.Group

	mu       sync.Mutex
	sessions map[[32]byte]entry
	gen      uint64    // counts the drops: an answer asked for before one is neither used nor kept after it
	failed   time.Time // the last question about a session that wasn't answered

	on atomic.Bool // the switch, as Watch last read it
}

func newCache(o Options, lookups *places) *cache {
	c := &cache{db: o.DB, org: o.Org, lookups: lookups, now: o.Elapsed, sessions: map[[32]byte]entry{},
		warn: func(ctx context.Context, what string, err error) {
			o.Logger.WarnContext(ctx, what, "error", err.Error())
		}}
	c.on.Store(o.On)
	return c
}

// On reports whether sign-in is required, as last read by Watch. It never waits. While the database doesn't answer
// it stays what it was, and never falls back to off.
func (s *Service) On() bool { return s.cache.on.Load() }

// SawOn is told when the database has refused the local principal: sign-in is on, before Watch has read it. So this server doesn't
// answer that it is off to the page it has just turned away. Watch goes on reading.
func (s *Service) SawOn() { s.cache.on.Store(true) }

// Watch reads the switch every second until ctx ends, so that a change holds here within 2 s. It doesn't wait for
// requests to ask: the first one after a quiet night would else go by yesterday's answer.
func (s *Service) Watch(ctx context.Context) {
	t := time.NewTicker(switchEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.cache.readSwitch(ctx)
		}
	}
}

func (c *cache) readSwitch(ctx context.Context) {
	qctx, cancel := context.WithTimeout(ctx, dbTimeout)
	defer cancel()
	on, err := c.db.SignInOn(qctx)
	if err != nil {
		if ctx.Err() == nil {
			c.warn(ctx, "sign_in_switch", err)
		}
		return
	}
	c.on.Store(on)
}

// Session returns the live session of a cookie, ErrNoSession, or ErrUnavailable when the database doesn't answer
// and hasn't confirmed the session in the last minute.
func (s *Service) Session(ctx context.Context, t Token) (*Session, error) {
	if !t.ok {
		return nil, ErrNoSession
	}
	return s.cache.session(ctx, t)
}

func (c *cache) session(ctx context.Context, t Token) (*Session, error) {
	c.mu.Lock()
	now, gen := c.now(), c.gen
	e, have := c.sessions[t.hash]
	down := !c.failed.IsZero() && now.Sub(c.failed) < retryAfter
	c.mu.Unlock()
	age := now.Sub(e.at)
	if have && age < freshFor && now.Before(e.absolute) {
		return &e.s, nil
	}
	if !down {
		// The key holds the generation, so nobody who asks after a drop shares an answer from before it.
		v, err, _ := c.flight.Do(string(t.hash[:])+strconv.FormatUint(gen, 10), func() (any, error) { return c.ask(ctx, t, gen) })
		if err == nil {
			return v.(*Session), nil
		}
		if errors.Is(err, ErrNoSession) {
			return nil, err
		}
	}
	if have && age < staleFor && now.Before(e.absolute) {
		return &e.s, nil
	}
	return nil, ErrUnavailable
}

// ask looks the session up and moves its idle expiry when due. It runs for everyone who waits, so it doesn't end
// with the request that started it.
func (c *cache) ask(ctx context.Context, t Token, gen uint64) (*Session, error) {
	asked := c.now()
	qctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), dbTimeout)
	defer cancel()
	var row *store.SessionRow
	asking := false
	err := c.lookups.do(qctx, false, func() error {
		asking = true
		var err error
		row, err = c.db.LookupSession(qctx, t.hash)
		return err
	})
	if err != nil && !asking { // too many look-ups at once, which says nothing of the database
		return nil, err
	}
	if err != nil {
		c.warn(ctx, "session_lookup", err)
		c.mu.Lock()
		c.failed = c.now()
		c.mu.Unlock()
		return nil, err
	}
	c.mu.Lock()
	c.failed = time.Time{}
	if row == nil || row.Org != c.org {
		delete(c.sessions, t.hash)
		c.mu.Unlock()
		return nil, ErrNoSession
	}
	s := Session{User: row.User, Name: row.Name, Email: row.Email, Role: row.Role}
	if c.gen == gen {
		c.sessions[t.hash] = entry{s: s, absolute: row.AbsoluteExpiry, at: asked}
	}
	c.mu.Unlock()
	if row.TouchDue {
		if err := c.db.TouchSession(qctx, t.hash); err != nil {
			c.warn(ctx, "session_touch", err)
		}
	}
	return &s, nil
}

// drop forgets a session that ended here.
func (c *cache) drop(hash [32]byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gen++
	delete(c.sessions, hash)
}

// dropUser forgets every session of a user who was changed here.
func (c *cache) dropUser(user uuid.UUID) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gen++
	for h, e := range c.sessions {
		if e.s.User == user {
			delete(c.sessions, h)
		}
	}
}

// sweep forgets what is too old to be used.
func (c *cache) sweep() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for h, e := range c.sessions {
		if c.now().Sub(e.at) >= staleFor {
			delete(c.sessions, h)
		}
	}
}
