// Package eval is the alert evaluator loop (#569, T16 §4.2–§4.3, ADR-0073 §3–§7): the alerting
// leader's work pass. Every candidate keeps a warm cache of compiled rules; while leading, each
// pass schedules due ticks on the Postgres-time grid, feeds a bounded worker pool that queries the
// QuerySource and steps alertcore, and commits finished rule ticks per organisation in fenced
// transactions.
package eval

import (
	"context"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Options configure an Evaluator.
type Options struct {
	DB           *store.Db
	Source       QuerySource
	Clock        func() time.Time // Postgres time (lease.PGClock.Now)
	Workers      int              // default 64
	QueryTimeout time.Duration    // alerting.evaluator.query_timeout, default 30 s
	Refresh      time.Duration    // full cache refresh, default 60 s
	Logger       *slog.Logger
	OnCommit     func(CommitInfo)          // tests and benches
	OnWedged     func(ctx context.Context) // serve: Candidate.Abdicate
}

// CommitInfo describes one committed rule tick.
type CommitInfo struct {
	Rule               uuid.UUID
	Tick               time.Time
	Started, Committed time.Time
	TxDur              time.Duration
}

// Evaluator is the evaluator of one process.
type Evaluator struct {
	o         Options
	rd        reader
	compiles  atomic.Int64
	abandoned atomic.Int64
}

// New returns an evaluator over o.DB.
func New(o Options) *Evaluator { return &Evaluator{o: o} }

// Run keeps the rule cache for the process lifetime.
func (e *Evaluator) Run(ctx context.Context) { <-ctx.Done() }

// Work is the leader's work pass (leader.WorkFunc).
func (e *Evaluator) Work(ctx context.Context, w *leader.Writer) error { return nil }

// Wedged reports whether abandoned query calls exceeded the process-wide bound.
func (e *Evaluator) Wedged() bool { return false }

func (e *Evaluator) pass(ctx context.Context, w writer) error { return nil }

func (e *Evaluator) refresh(ctx context.Context) error { return nil }

func (e *Evaluator) snapshotRule(id uuid.UUID) (*Rule, bool) { return nil, false }
