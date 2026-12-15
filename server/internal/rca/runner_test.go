package rca

import (
	"context"
	"math"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/telemetry"
)

// nopWriter is a writer that never writes.
type nopWriter struct{ f core.Fence }

func (w nopWriter) Fence() core.Fence { return w.f }

func (w nopWriter) Write(context.Context, core.OrgID, func(context.Context, *store.OrgTx) error) error {
	return nil
}

// §4.1: a job is queued once per (organisation, incident); a full queue drops and counts; EndTerm
// empties the queue.
func TestRunnerQueue(t *testing.T) {
	reg := prometheus.NewRegistry()
	r, err := New(Options{DB: new(store.Db), Queue: 2, Registerer: reg})
	if err != nil {
		t.Fatal(err)
	}
	org := core.OrgID(uuid.New())
	w := nopWriter{f: core.Fence{JobKey: core.JobAlertingLeader, Token: 1}}
	a, b, c := uuid.New(), uuid.New(), uuid.New()
	r.Enqueue(w, org, []uuid.UUID{a, a})
	r.Enqueue(w, org, []uuid.UUID{b, c})
	q := r.queued()
	if len(q) != 2 || q[0].id != a || q[1].id != b {
		t.Fatalf("queue %v, want a then b", q)
	}
	if v := testutil.ToFloat64(r.dropped); v != 1 {
		t.Errorf("dropped %v, want 1 (c)", v)
	}
	r.EndTerm()
	if q := r.queued(); len(q) != 0 {
		t.Errorf("queue after EndTerm %v, want empty", q)
	}
}

// lagClock is a settable TestLagClock.
type lagClock struct{ t time.Time }

func (c *lagClock) now() time.Time { return c.t }

// lagSeries is dash_job_lag_seconds{job="rca1"} gathered from g: its count and sum (found false:
// no such series).
func lagSeries(t *testing.T, g prometheus.Gatherer) (count uint64, sum float64, found bool) {
	t.Helper()
	mfs, err := g.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != telemetry.JobLagName {
			continue
		}
		for _, m := range mf.GetMetric() {
			for _, l := range m.GetLabel() {
				if l.GetName() == "job" && l.GetValue() == JobLagJob {
					return m.GetHistogram().GetSampleCount(), m.GetHistogram().GetSampleSum(), true
				}
			}
		}
	}
	return 0, 0, false
}

// T06 §7, plan §4 rows 1, 2, 4 (#721): a job's lag runs from its first queueing (a job queued
// again keeps its stamp) to its take, observed once per take.
func TestJobLagObserved(t *testing.T) {
	reg := prometheus.NewRegistry()
	clk := &lagClock{t: time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)}
	t0 := clk.t
	r, err := New(Options{DB: new(store.Db), Registerer: reg, TestLagClock: clk.now})
	if err != nil {
		t.Fatal(err)
	}
	org := core.OrgID(uuid.New())
	w := nopWriter{f: core.Fence{JobKey: core.JobAlertingLeader, Token: 1}}
	a, b := uuid.New(), uuid.New()
	r.Enqueue(w, org, []uuid.UUID{a})
	clk.t = t0.Add(400 * time.Millisecond)
	r.Enqueue(w, org, []uuid.UUID{a, b})
	clk.t = t0.Add(1500 * time.Millisecond)
	for range 2 {
		j, _, ok := r.take()
		if !ok {
			t.Fatal("take: no job")
		}
		r.done(j.k)
	}
	if n := testutil.CollectAndCount(reg, telemetry.JobLagName); n != 1 {
		t.Fatalf("%d dash_job_lag_seconds series, want 1", n)
	}
	count, sum, _ := lagSeries(t, reg)
	if count != 2 || math.Abs(sum-2.6) > 1e-9 {
		t.Errorf("count %d sum %v, want 2 and 2.6 (a 1.5 s from its first stamp, b 1.1 s)", count, sum)
	}
}

// Plan §4 row 6 (#721): jobs EndTerm drops are not observed; the series is exported from New.
func TestJobLagEndTermUnobserved(t *testing.T) {
	reg := prometheus.NewRegistry()
	r, err := New(Options{DB: new(store.Db), Registerer: reg})
	if err != nil {
		t.Fatal(err)
	}
	w := nopWriter{f: core.Fence{JobKey: core.JobAlertingLeader, Token: 1}}
	r.Enqueue(w, core.OrgID(uuid.New()), []uuid.UUID{uuid.New()})
	r.EndTerm()
	count, _, found := lagSeries(t, reg)
	if !found || count != 0 {
		t.Errorf("series found %v count %d, want the series at 0", found, count)
	}
}

// Serve's wiring (#721): a runner given JobLag observes into it and leaves its registration to the
// owner.
func TestJobLagShared(t *testing.T) {
	reg := prometheus.NewRegistry()
	vec := telemetry.NewJobLag()
	r, err := New(Options{DB: new(store.Db), Registerer: reg, JobLag: vec})
	if err != nil {
		t.Fatal(err)
	}
	if n := testutil.CollectAndCount(reg, telemetry.JobLagName); n != 0 {
		t.Errorf("the runner registered dash_job_lag_seconds (%d series), want the owner to", n)
	}
	w := nopWriter{f: core.Fence{JobKey: core.JobAlertingLeader, Token: 1}}
	r.Enqueue(w, core.OrgID(uuid.New()), []uuid.UUID{uuid.New()})
	j, _, ok := r.take()
	if !ok {
		t.Fatal("take: no job")
	}
	r.done(j.k)
	reg2 := prometheus.NewRegistry()
	reg2.MustRegister(vec)
	stat, _, err := telemetry.JobLagWithin(reg2, JobLagJob, 1, 0.99)
	if err != nil || stat.Count != 1 {
		t.Errorf("JobLagWithin %+v %v, want Count 1", stat, err)
	}
}
