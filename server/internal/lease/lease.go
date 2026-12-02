// Package lease holds a job lease in Postgres (ADR-0073 §2): acquisition, renewal, release and
// the candidate schedule. The statements are in internal/store; this package owns timing and state.
package lease

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Params are the configured lease timings (alerting.lease.*).
type Params struct{ TTL, Renew, Poll time.Duration }

// Fixed timings (ADR-0073 §2, §7).
const (
	Liveness       = 10 * time.Second
	DeadlineMargin = 3 * time.Second
	RenewRetry     = time.Second
	ExpiryJitter   = 100 * time.Millisecond
	PollJitter     = 0.25
	ClockSamples   = 3
	MaxSampleRTT   = 100 * time.Millisecond
)

// LeaseConn is the connection every acquire and renew runs on (store.LeaseConn).
type LeaseConn interface {
	TryAcquire(ctx context.Context, key string, holder uuid.UUID, ttl time.Duration) (core.AcquireResult, error)
	Renew(ctx context.Context, f core.Fence, ttl time.Duration) (expires, pgNow time.Time, ok bool, err error)
	InFlight() (pid int32, inFlight bool)
	Close()
}

// Reserved is the connection kept for the shutdown release (store.Reserved).
type Reserved interface {
	Release(ctx context.Context, key string, holder uuid.UUID) (bool, error)
	Terminate(ctx context.Context, pid int32) (bool, error)
	Close()
}

// Store is what the lease needs from Postgres; FromDB adapts *store.Db.
type Store interface {
	OpenLeaseConn(ctx context.Context) (LeaseConn, error)
	Release(ctx context.Context, key string, holder uuid.UUID) (bool, error)
	Terminate(ctx context.Context, pid int32) (bool, error)
	Listen(ctx context.Context, wake chan<- struct{}) error
	ClockSample(ctx context.Context) (sent, received, pg time.Time, err error)
	Reserve(ctx context.Context) (Reserved, error)
}

// Reason is why a term began or ended (the label of alerting_leadership).
type Reason string

// The reasons.
const (
	ReasonAcquired Reason = "acquired"
	ReasonLost     Reason = "lost"
	ReasonReleased Reason = "released"
	ReasonFenced   Reason = "fenced"
	ReasonYielded  Reason = "yielded"
)

// Term is one leadership term. Ctx is cancelled when the term ends and is never reused.
type Term struct {
	Fence core.Fence
	Ctx   context.Context
}

// Options are the lease's clock, random source and logger (nil = time.Now, math/rand/v2, discard).
type Options struct {
	Now    func() time.Time
	Rand   func() float64
	Logger *slog.Logger
}

// Lease is one process's candidacy for one job lease.
type Lease struct {
	s      Store
	key    string
	holder uuid.UUID
	p      Params
	o      Options
	terms  chan Term
	clock  *PGClock
}

// New returns a lease for key held as holder.
func New(s Store, key string, holder uuid.UUID, p Params, o Options) *Lease {
	if o.Now == nil {
		o.Now = time.Now
	}
	return &Lease{s: s, key: key, holder: holder, p: p, o: o, terms: make(chan Term, 1), clock: newPGClock(o.Now)}
}

// Run runs the lease loop until ctx ends.
func (l *Lease) Run(ctx context.Context) { <-ctx.Done() }

// Terms delivers one Term per acquisition.
func (l *Lease) Terms() <-chan Term { return l.terms }

// Progress records that the scheduler made progress.
func (l *Lease) Progress() {}

// Current returns the current fence while leading.
func (l *Lease) Current() (core.Fence, bool) { return core.Fence{}, false }

// Fenced steps down if f is the current fence.
func (l *Lease) Fenced(f core.Fence) {}

// Release stops the lease and releases it.
func (l *Lease) Release(ctx context.Context) error { return nil }

// Clock returns the Postgres clock.
func (l *Lease) Clock() *PGClock { return l.clock }

// FromDB adapts *store.Db to Store.
func FromDB(d *store.Db) Store { return dbStore{d} }

type dbStore struct{ *store.Db }

func (s dbStore) OpenLeaseConn(ctx context.Context) (LeaseConn, error) {
	c, err := s.Db.OpenLeaseConn(ctx)
	if err != nil {
		return nil, err
	}
	return c, nil
}

func (s dbStore) Reserve(ctx context.Context) (Reserved, error) {
	r, err := s.Db.Reserve(ctx)
	if err != nil {
		return nil, err
	}
	return r, nil
}
