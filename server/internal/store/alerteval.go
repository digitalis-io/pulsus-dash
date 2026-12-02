package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var errEvalTODO = errors.New("store: evaluator statements not implemented")

// RulesForEval lists every live rule of every organisation (rules_for_eval(1, 0)).
func (d *Db) RulesForEval(ctx context.Context) ([]core.EvalRuleRef, error) { return nil, errEvalTODO }

// RuleSpecsAt reads the specs of the given rule versions.
func (t *OrgTx) RuleSpecsAt(ctx context.Context, refs []core.EvalRuleRef) ([]core.RuleVersion, error) {
	return nil, errEvalTODO
}

// RuleEvalMarks reads last_eval_at of the given rules.
func (t *OrgTx) RuleEvalMarks(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]time.Time, error) {
	return nil, errEvalTODO
}

// Instances streams the instances of the given rules (nil: all).
func (t *OrgTx) Instances(ctx context.Context, ids []uuid.UUID, fn func(core.InstanceRow) error) error {
	return errEvalTODO
}

// WriteEvalBatch writes one chunk of rule ticks.
func (t *OrgTx) WriteEvalBatch(ctx context.Context, b core.EvalBatch) ([]core.InstanceKey, error) {
	return nil, errEvalTODO
}

// MaintainAlertingPartitions maintains the alerting leaves.
func (d *Db) MaintainAlertingPartitions(ctx context.Context) (PartitionReport, error) {
	return PartitionReport{}, errEvalTODO
}

// ListenChannel LISTENs on ch.
func (d *Db) ListenChannel(ctx context.Context, ch core.NotifyChannel, wake, ready chan<- struct{}) error {
	<-ctx.Done()
	return nil
}
