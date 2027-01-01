package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/dispatch"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/retention"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// fakeMaintainer returns its scripted outcome.
type fakeMaintainer struct {
	rep        store.PartitionReport
	err        error
	horizon    int
	horizonErr error
	alertErr   error
}

func (f *fakeMaintainer) MaintainAuditPartitions(context.Context, int) (store.PartitionReport, error) {
	return f.rep, f.err
}

func (f *fakeMaintainer) AuditPartitionHorizon(context.Context) (int, error) {
	return f.horizon, f.horizonErr
}

func (f *fakeMaintainer) MaintainAlertingPartitions(context.Context) (store.PartitionReport, error) {
	return store.PartitionReport{}, f.alertErr
}

type fakeHeld struct{ audit int }

func (f *fakeHeld) RecordHeld(context.Context, int, int)          {}
func (f *fakeHeld) RecordAuditHeld(_ context.Context, months int) { f.audit = months }

// logRecords returns "LEVEL msg" for every JSON record in out, and clears it.
func logRecords(t *testing.T, out *lockedBuffer) []string {
	t.Helper()
	var recs []string
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		if line == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("log line %q: %v", line, err)
		}
		recs = append(recs, m["level"].(string)+" "+m["msg"].(string))
	}
	out.mu.Lock()
	out.buf.Reset()
	out.mu.Unlock()
	return recs
}

func TestMaintainOnce(t *testing.T) {
	out := &lockedBuffer{}
	logger := slog.New(slog.NewJSONHandler(out, nil))
	state := &core.PartitionState{}
	ctx := context.Background()
	collision := errors.New("audit_partition_collision: public.audit_events_r13_2027_01 exists but is not the expected partition (SQLSTATE PD001)")

	ok := &fakeMaintainer{rep: store.PartitionReport{Created: 1, Dropped: 0, Horizon: 3}}
	if err := maintainOnce(ctx, ok, logger, state, nil); err != nil {
		t.Fatalf("maintainOnce = %v", err)
	}
	if got := state.Check(); got != "ok" {
		t.Errorf("after ok: Check() = %q, want ok", got)
	}
	if recs := logRecords(t, out); strings.Join(recs, ";") != "INFO audit partitions;INFO alerting partitions" {
		t.Errorf("after ok: records %v, want Info audit partitions and alerting partitions", recs)
	}

	held := &fakeHeld{}
	if err := maintainOnce(ctx, &fakeMaintainer{rep: store.PartitionReport{Held: 5, Horizon: 3}}, logger, state, held); err != nil || held.audit != 5 {
		t.Errorf("5 months wait: %v, %d told", err, held.audit)
	}
	logRecords(t, out)

	failing := &fakeMaintainer{err: collision, horizon: 3}
	if err := maintainOnce(ctx, failing, logger, state, nil); err == nil {
		t.Error("maintainOnce with a failing maintain = nil, want the error")
	}
	if got := state.Check(); got != "low" {
		t.Errorf("after 1 failure: Check() = %q, want low", got)
	}
	if recs := logRecords(t, out); strings.Join(recs, ";") != "ERROR audit_partitions_failed;ERROR audit_partition_horizon_low;INFO alerting partitions" {
		t.Errorf("after 1 failure: records %v", recs)
	}
	_ = maintainOnce(ctx, failing, logger, state, nil)
	_ = maintainOnce(ctx, failing, logger, state, nil)
	if got := state.Check(); got != "error" {
		t.Errorf("after 3 failures: Check() = %q, want error", got)
	}
	logRecords(t, out)
	if err := maintainOnce(ctx, ok, logger, state, nil); err != nil || state.Check() != "ok" {
		t.Errorf("recovery: %v, Check() = %q; want ok", err, state.Check())
	}
	logRecords(t, out)

	fresh := &core.PartitionState{}
	both := &fakeMaintainer{err: errors.New("down"), horizonErr: errors.New("down")}
	_ = maintainOnce(ctx, both, logger, fresh, nil)
	if _, known := fresh.Horizon(); fresh.Check() != "low" || fresh.Failures() != 1 || known {
		t.Errorf("both failing on a fresh state: Check() = %q, failures %d, known %v; want low, 1, false", fresh.Check(), fresh.Failures(), known)
	}
	if recs := logRecords(t, out); strings.Join(recs, ";") != "ERROR audit_partitions_failed;ERROR audit_partition_horizon_low;INFO alerting partitions" {
		t.Errorf("both failing: records %v", recs)
	}

	// #569: the run fails when the alerting maintenance does; the audit state is unaffected.
	alerting := &fakeMaintainer{rep: store.PartitionReport{Horizon: 3}, alertErr: errors.New("alerting_partition_collision")}
	if err := maintainOnce(ctx, alerting, logger, state, nil); err == nil {
		t.Error("maintainOnce with a failing alerting maintain = nil, want the error")
	}
	if recs := logRecords(t, out); strings.Join(recs, ";") != "INFO audit partitions;ERROR alerting_partitions_failed" {
		t.Errorf("alerting failing: records %v", recs)
	}
}

// pruneRecorder records the order of the cleanup's calls.
type pruneRecorder struct {
	mu    sync.Mutex
	calls []string
}

func (r *pruneRecorder) add(s string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, s)
}

type fakeJobs struct {
	r   *pruneRecorder
	err error
}

func (f fakeJobs) PruneJobs(context.Context) (int64, error) { f.r.add("jobs"); return 0, f.err }

type fakeDispatch struct{ r *pruneRecorder }

func (f fakeDispatch) Prune(context.Context, time.Time) (dispatch.PruneCounts, error) {
	f.r.add("dispatch")
	return dispatch.PruneCounts{}, nil
}

type fakeConverge struct{ r *pruneRecorder }

func (f fakeConverge) Converge(context.Context) (retention.ConvergeReport, error) {
	f.r.add("converge")
	return retention.ConvergeReport{}, nil
}

// TestPruneAll (#641 §2, T11-010): the daily cleanup runs the delivery jobs' prune, the
// dispatcher's and the retention converge job once each, in that order; an error in the first is
// logged and skips neither of the others.
func TestPruneAll(t *testing.T) {
	out := &lockedBuffer{}
	logger := slog.New(slog.NewJSONHandler(out, nil))
	r := &pruneRecorder{}
	pruneAll(context.Background(), fakeJobs{r: r, err: errors.New("jobs down")}, fakeDispatch{r: r}, fakeConverge{r: r}, logger)
	if got := strings.Join(r.calls, ","); got != "jobs,dispatch,converge" {
		t.Errorf("calls %s, want jobs,dispatch,converge", got)
	}
	if recs := strings.Join(logRecords(t, out), ";"); !strings.Contains(recs, "ERROR alerting_delivery_prune_failed") {
		t.Errorf("records %s, want the jobs' error logged", recs)
	}
}
