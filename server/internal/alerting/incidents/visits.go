package incidents

import (
	"context"
	"errors"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// A visit in its own goroutine, its overrun, its outcome and the adaptive batch (#737 §3.3).

// visitRun is a visit in its goroutine: res receives its outcome, done closes when it exits.
type visitRun struct {
	res  chan visitResult
	done chan struct{}
}

// visitResult is a visit's outcome under the token it ran with.
type visitResult struct {
	v     visit
	err   error
	token int64
}

// start runs org's visit in its own goroutine under visitBudget and waits for it at most
// visitBudget + visitGrace. It returns the outcome; nil when the visit overran (it is left behind,
// the batch halved); the pass's error when ctx ended first (the visit, whose context derives from
// ctx, ends soon after and is drained by a later pass).
func (g *Grouper) start(ctx context.Context, w Writer, org core.OrgID) (*visitResult, error) {
	batch := g.batchOf(org)
	fence := w.Fence()
	run := &visitRun{res: make(chan visitResult, 1), done: make(chan struct{})}
	g.runMu.Lock()
	g.running[org] = run
	g.runMu.Unlock()
	go func() {
		defer close(run.done)
		vctx, cancel := context.WithTimeout(ctx, visitBudget)
		defer cancel()
		var v visit
		err := w.Write(vctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			var err error
			if v, err = g.visit(ctx, tx, fence, batch); err != nil {
				return err
			}
			// Never commit late: a visit whose deadline passed rolls back.
			return ctx.Err()
		})
		run.res <- visitResult{v: v, err: err, token: fence.Token}
	}()
	timer := time.NewTimer(visitBudget + visitGrace)
	defer timer.Stop()
	select {
	case r := <-run.res:
		<-run.done
		g.runMu.Lock()
		delete(g.running, org)
		g.runMu.Unlock()
		return &r, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timer.C:
		g.shrink(org)
		g.failed.WithLabelValues("overrun").Inc()
		g.log.Warn("alerting_incident_grouper_overrun", "org", org.String(), "waited", (visitBudget + visitGrace).String(),
			"batch", g.batchOf(org))
		return nil, nil
	}
}

// outcome applies a visit's outcome: a commit's counts, idle state and OnCommit, and the adaptive
// batch. A fenced or ended term, or a cancelled pass, is returned.
func (g *Grouper) outcome(ctx context.Context, w Writer, org core.OrgID, r visitResult) error {
	err := r.err
	switch {
	case err == nil:
	case errors.Is(err, core.ErrFenced), errors.Is(err, leader.ErrNotLeader):
		return err
	case ctx.Err() != nil:
		return ctx.Err()
	default:
		g.failed.WithLabelValues("tx").Inc()
		g.log.Warn("alerting_incident_grouper_failed", "stage", "visit", "org", org.String(), "batch", g.batchOf(org), "error", err.Error())
		if timedOut(err) {
			g.shrink(org)
		}
		return nil
	}
	g.applied(w, org, r.v)
	if g.streak[org]++; g.streak[org] >= growAfter {
		g.batch[org] = min(2*g.batchOf(org), g.o.Batch)
		g.streak[org] = 0
	}
	return nil
}

// applied records a committed visit: its counts, the organisation's idle state and OnCommit.
func (g *Grouper) applied(w Writer, org core.OrgID, v visit) {
	g.failed.WithLabelValues("decode").Add(float64(v.decode))
	g.opened.Add(float64(v.opened))
	g.obsolete.Add(float64(v.obsolete))
	if g.o.OnCommit != nil && len(v.touched) > 0 {
		g.o.OnCommit(w, org, v.touched)
	}
	if v.read == 0 && v.held == 0 && !v.more {
		g.idle[org] = g.o.Clock()
	} else {
		delete(g.idle, org)
	}
	if v.read > 0 || v.opened > 0 || v.merged > 0 {
		g.log.Debug("alerting_incident_grouper_visit", "org", org.String(), "read", v.read, "held", v.held, "opened", v.opened,
			"stamped", v.stamped, "merged", v.merged)
	}
}

// drainLate takes the visits left behind that have returned: a commit under the current token is
// applied (counts, idle state, OnCommit); any other outcome is discarded.
func (g *Grouper) drainLate(w Writer, token int64) {
	g.runMu.Lock()
	defer g.runMu.Unlock()
	for org, run := range g.running {
		select {
		case <-run.done:
		default:
			continue
		}
		delete(g.running, org)
		if r := <-run.res; r.err == nil && r.token == token {
			g.applied(w, org, r.v)
		}
	}
}

// isRunning reports whether org's visit left behind still runs.
func (g *Grouper) isRunning(org core.OrgID) bool {
	g.runMu.Lock()
	defer g.runMu.Unlock()
	_, ok := g.running[org]
	return ok
}

// batchOf is org's current visit batch (Options.Batch until it adapts).
func (g *Grouper) batchOf(org core.OrgID) int {
	if b, ok := g.batch[org]; ok {
		return b
	}
	return g.o.Batch
}

// shrink halves org's batch (not below minBatch) and resets its streak.
func (g *Grouper) shrink(org core.OrgID) {
	g.batch[org] = max(g.batchOf(org)/2, minBatch)
	g.streak[org] = 0
}

// timedOut reports a visit that ran out of time: its deadline, or a Postgres statement timeout
// (SQLSTATE 57014).
func timedOut(err error) bool {
	return errors.Is(err, context.DeadlineExceeded) || store.SQLState(err) == "57014"
}
