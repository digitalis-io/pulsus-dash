package eval

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The pass reads and writes through two small interfaces, so the unit tests need no Postgres;
// the adapters below implement them over *store.Db, *store.OrgTx and *leader.Writer.

// reader is what the cache, the loader and the reloaders read.
type reader interface {
	RulesForEval(ctx context.Context) ([]core.EvalRuleRef, error)
	// ReadOrg runs fn in one transaction bound to org.
	ReadOrg(ctx context.Context, org core.OrgID, fn func(ctx context.Context, r orgReader) error) error
	// ListenRules LISTENs on dash_alerting_rules (store.Db.ListenChannel's contract).
	ListenRules(ctx context.Context, wake, ready chan<- struct{}) error
	// HeartbeatOrgIDs lists the organisations with a live heartbeat contact point (#645).
	HeartbeatOrgIDs(ctx context.Context) ([]core.OrgID, error)
}

// orgReader reads one organisation in one transaction (*store.OrgTx).
type orgReader interface {
	TenantBindings(ctx context.Context) ([]core.TenantBinding, error)
	RuleSpecsAt(ctx context.Context, refs []core.EvalRuleRef) ([]core.RuleVersion, error)
	RuleEvalMarks(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]time.Time, error)
	Instances(ctx context.Context, ids []uuid.UUID, fn func(core.InstanceRow) error) error
	// RuleTickState reads a rule's pause flag (#616; false for a deleted rule), evaluation
	// epoch (#682), whether it was just brought back, and when it was last brought back or resumed, now.
	RuleTickState(ctx context.Context, id uuid.UUID) (core.RuleTick, error)
	// GrouperFrontier reads the frontier the incident grouper persisted (#694; nil: none), the
	// organisation's floor.
	GrouperFrontier(ctx context.Context) (*time.Time, error)
}

// writer is the term's fenced writer (*leader.Writer).
type writer interface {
	Fence() core.Fence
	Write(ctx context.Context, org core.OrgID, fn func(ctx context.Context, tx evalTx) error) error
	// MarkProgress reports scheduler progress to the term's lease (ADR-0084).
	MarkProgress()
}

// evalTx is one fenced transaction (*store.OrgTx).
type evalTx interface {
	// WriteEvalBatch writes a chunk (store.OrgTx.WriteEvalBatch): the instance keys it deleted,
	// the outbox events it inserted and the rules whose mark did not move (stale).
	WriteEvalBatch(ctx context.Context, b core.EvalBatch) (deleted []core.InstanceKey, events []int64, stale []uuid.UUID, err error)
	// StampEventsVisible is the transaction's last statement before COMMIT (ADR-0076).
	StampEventsVisible(ctx context.Context, ids []int64) error
	// InsertHeartbeatEvent writes the organisation's heartbeat event of one tick (#645); ok is
	// false for a replay.
	InsertHeartbeatEvent(ctx context.Context, ev core.HeartbeatEvent) (int64, bool, error)
}

// dbReader reads Postgres.
type dbReader struct{ d *store.Db }

func (r dbReader) RulesForEval(ctx context.Context) ([]core.EvalRuleRef, error) {
	return r.d.RulesForEval(ctx)
}

func (r dbReader) ReadOrg(ctx context.Context, org core.OrgID, fn func(ctx context.Context, r orgReader) error) error {
	return r.d.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error { return fn(ctx, tx) })
}

func (r dbReader) HeartbeatOrgIDs(ctx context.Context) ([]core.OrgID, error) {
	return r.d.HeartbeatOrgIDs(ctx)
}

func (r dbReader) ListenRules(ctx context.Context, wake, ready chan<- struct{}) error {
	return r.d.ListenChannel(ctx, core.NotifyAlertingRules, wake, ready)
}

// leaderWriter writes through the term's leader.Writer (fenced, T16-006).
type leaderWriter struct{ w *leader.Writer }

func (w leaderWriter) Fence() core.Fence { return w.w.Fence() }

func (w leaderWriter) MarkProgress() { w.w.MarkProgress() }

func (w leaderWriter) Write(ctx context.Context, org core.OrgID, fn func(ctx context.Context, tx evalTx) error) error {
	return w.w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error { return fn(ctx, tx) })
}
