package eval

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// reader is what the cache, the loader and the reloaders read (adapters: *store.Db, *store.OrgTx).
type reader interface {
	RulesForEval(ctx context.Context) ([]core.EvalRuleRef, error)
	ReadOrg(ctx context.Context, org core.OrgID, fn func(ctx context.Context, r orgReader) error) error
	ListenRules(ctx context.Context, wake, ready chan<- struct{}) error
}

// orgReader reads one organisation in one transaction.
type orgReader interface {
	TenantBindings(ctx context.Context) ([]core.TenantBinding, error)
	RuleSpecsAt(ctx context.Context, refs []core.EvalRuleRef) ([]core.RuleVersion, error)
	RuleEvalMarks(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]time.Time, error)
	Instances(ctx context.Context, ids []uuid.UUID, fn func(core.InstanceRow) error) error
}

// writer is the term's fenced writer (leader.Writer).
type writer interface {
	Fence() core.Fence
	Write(ctx context.Context, org core.OrgID, fn func(ctx context.Context, tx evalTx) error) error
}

// evalTx is one fenced transaction.
type evalTx interface {
	WriteEvalBatch(ctx context.Context, b core.EvalBatch) ([]core.InstanceKey, error)
}

type dbReader struct{ d *store.Db }

func (r dbReader) RulesForEval(ctx context.Context) ([]core.EvalRuleRef, error) { return nil, nil }
func (r dbReader) ReadOrg(ctx context.Context, org core.OrgID, fn func(ctx context.Context, r orgReader) error) error {
	return nil
}
func (r dbReader) ListenRules(ctx context.Context, wake, ready chan<- struct{}) error { return nil }

type leaderWriter struct{ w *leader.Writer }

func (w leaderWriter) Fence() core.Fence { return w.w.Fence() }
func (w leaderWriter) Write(ctx context.Context, org core.OrgID, fn func(ctx context.Context, tx evalTx) error) error {
	return nil
}
