package main

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/dispatch"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/retention"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Partition maintenance in serve (plan #61 §4.4, #569): until the worker's maintenance job
// exists, serve keeps the class-13 audit leaves three months ahead and the alerting leaves
// (transitions 3 months, evaluation stats 7 days ahead), and drops expired ones.
const (
	auditMonthsAhead   = 3
	auditEveryDefault  = 24 * time.Hour
	auditRetryDefault  = time.Hour
	auditMaintainLimit = time.Minute // one run; the function's lock_timeout is 5 s
)

// partitionMaintainer is the part of store.Db the maintenance loop uses.
type partitionMaintainer interface {
	MaintainAuditPartitions(ctx context.Context, monthsAhead int) (store.PartitionReport, error)
	AuditPartitionHorizon(ctx context.Context) (int, error)
	MaintainAlertingPartitions(ctx context.Context) (store.PartitionReport, error)
}

// maintainOnce runs one maintenance of the audit and then the alerting leaves, records the audit
// outcome in state (the /readyz audit_partitions check) and logs both. It returns the error of
// either: the run fails if either does. When the audit maintenance fails, the horizon is read on
// its own so that /readyz still knows how far the valid leaves reach.
func maintainOnce(ctx context.Context, m partitionMaintainer, logger *slog.Logger, state *core.PartitionState, _ any) error {
	runCtx, cancel := context.WithTimeout(ctx, auditMaintainLimit)
	defer cancel()
	rep, err := m.MaintainAuditPartitions(runCtx, auditMonthsAhead)
	if err == nil {
		state.Record(rep.Horizon, true, nil)
		logger.InfoContext(ctx, "audit partitions", "created", rep.Created, "dropped", rep.Dropped, "horizon_months", rep.Horizon)
	} else {
		h, herr := m.AuditPartitionHorizon(runCtx)
		state.Record(h, herr == nil, err)
		logger.ErrorContext(ctx, "audit_partitions_failed", "error", err.Error())
	}
	if check := state.Check(); check == "low" || check == "error" {
		h, known := state.Horizon()
		horizon := any(h)
		if !known {
			horizon = "unknown"
		}
		logger.ErrorContext(ctx, "audit_partition_horizon_low", "state", check, "horizon_months", horizon, "failures", state.Failures())
	}
	arep, aerr := m.MaintainAlertingPartitions(runCtx)
	if aerr == nil {
		logger.InfoContext(ctx, "alerting partitions", "created", arep.Created, "dropped", arep.Dropped)
	} else {
		logger.ErrorContext(ctx, "alerting_partitions_failed", "error", aerr.Error())
	}
	return errors.Join(err, aerr)
}

// maintainAuditPartitions runs maintainOnce now, then after every when a run succeeded and after
// retry when it failed, until ctx is done. prune (nil: none) runs after each maintenance: the
// delivery jobs' cleanup (#572), which logs its own outcome. ran (tests only) is called after
// each run.
func maintainAuditPartitions(ctx context.Context, m partitionMaintainer, logger *slog.Logger, state *core.PartitionState, every, retry time.Duration,
	prune func(context.Context), ran func(error)) {
	if every <= 0 {
		every = auditEveryDefault
	}
	if retry <= 0 {
		retry = auditRetryDefault
	}
	for {
		err := maintainOnce(ctx, m, logger, state, nil)
		if prune != nil {
			prune(ctx)
		}
		if ran != nil {
			ran(err)
		}
		wait := every
		if err != nil {
			wait = retry
		}
		t := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-t.C:
		}
	}
}

// The daily cleanup's parts (#641): stubs until pruneAll lands.
type (
	jobPruner interface {
		PruneJobs(ctx context.Context) (int64, error)
	}
	dispatchPruner interface {
		Prune(ctx context.Context, now time.Time) (dispatch.PruneCounts, error)
	}
	retentionConverger interface {
		Converge(ctx context.Context) (retention.ConvergeReport, error)
	}
)

// pruneAll is a stub.
func pruneAll(context.Context, jobPruner, dispatchPruner, retentionConverger, *slog.Logger) {}
