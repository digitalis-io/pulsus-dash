package eval

import (
	"context"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Test access to the evaluator's internals (package eval_test).

type (
	Reader    = reader
	OrgReader = orgReader
	Writer    = writer
	Tx        = evalTx
)

var (
	DueTick         = dueTick
	IdemKey         = idemKey
	TransitionID    = transitionID
	PlaceholderHash = keyhash.Placeholder
)

// NewWith returns an evaluator over rd instead of o.DB.
func NewWith(o Options, rd Reader) *Evaluator {
	e := New(o)
	e.rd = rd
	return e
}

// SetReader replaces the evaluator's reader (before Run and the first pass).
func (e *Evaluator) SetReader(rd Reader) { e.rd = rd }

// DBReader is the production reader over d.
func DBReader(d *store.Db) Reader { return dbReader{d} }

// LeaderWriter is the production writer over w.
func LeaderWriter(w *leader.Writer) Writer { return leaderWriter{w} }

// Pass runs one work pass with w.
func (e *Evaluator) Pass(ctx context.Context, w Writer) error { return e.pass(ctx, w) }

// StepWith runs one Step with w.
func (e *Evaluator) StepWith(ctx context.Context, w Writer) error { return e.step(ctx, w) }

// Refresh runs one cache refresh.
func (e *Evaluator) Refresh(ctx context.Context) error { return e.refresh(ctx) }

// Compiles is the number of rule versions compiled so far.
func (e *Evaluator) Compiles() int64 { return e.compiles.Load() }

// Rule returns the snapshot's rule id.
func (e *Evaluator) Rule(id uuid.UUID) (*Rule, bool) { return e.snapshotRule(id) }

// Abandoned is the number of query calls past their deadline that have not returned.
func (e *Evaluator) Abandoned() int64 { return e.abandoned.Load() }

// CarryID is the carry id of #666 §4.1.
var CarryID = carryID

// DueTickFloor is dueTickFloor (#694).
var DueTickFloor = dueTickFloor

// HeartbeatGoroutines is the heartbeat writers' write and logger goroutines alive, over every term.
func (e *Evaluator) HeartbeatGoroutines() (writes, loggers int64) {
	return e.hbWrites.Load(), e.hbLoggers.Load()
}

// EndLifetime ends the evaluator's lifetime context (Run's, for an evaluator never Run).
func (e *Evaluator) EndLifetime() { e.lifeCancel() }
