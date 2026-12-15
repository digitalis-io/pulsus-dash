//go:build itest

package rca

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
	"github.com/digitalis-io/pulsus-dash/server/internal/telemetry"
)

// load:rca-stage1-lag (#721, T05 §7.1, PRF-013, T06 §7): an interim workload check until #720
// moves the gate to the T05 §4.5 replay corpus. The stage-1 lag corpus is the storyboard copied
// as lagScenarios entity-disjoint scenarios, lagStagger apart, replayed at lagCompression through
// the real grouper, the real sweep and the production runner options; the gate reads the exported
// dash_job_lag_seconds{job="rca1"}: p99 ≤ 1 s.

const (
	lagScenarios = 12
	lagStagger   = 10 * time.Second
	// lagTick is one event second at 4× compression.
	lagTick = 250 * time.Millisecond
	// lagSweep is the production 30 s sweep at the same compression.
	lagSweep = 7500 * time.Millisecond
	// lagTail bounds the ticks after the corpus's end until quiescence.
	lagTail = 40
	// lagMinRuns is the fewest observations that make the p99 meaningful.
	lagMinRuns = 100
)

// lagAlert is one alert of the lag corpus: its scenario and its storyboard alert, shifted.
type lagAlert struct {
	scenario int
	alert    incidentstest.Alert
}

// lagEntity is scenario k's copy of a storyboard entity.
func lagEntity(k int, name string) string { return fmt.Sprintf("s%02d.%s", k, name) }

// lagCorpus is the lag corpus: its alerts in scenario order, its graph (the union of the
// scenarios' chains) and its last alert time.
func lagCorpus() ([]lagAlert, mapGraph, time.Time) {
	g := mapGraph{}
	var out []lagAlert
	var last time.Time
	for k := range lagScenarios {
		names := []string{"gateway", "checkout", "payments", "psp-api"}
		for i := 1; i < len(names); i++ {
			g.link(lagEntity(k, names[i-1]), lagEntity(k, names[i]))
		}
		for _, a := range incidentstest.StoryboardAlerts() {
			a.Entity = lagEntity(k, a.Entity)
			a.At = a.At.Add(time.Duration(k) * lagStagger)
			out = append(out, lagAlert{scenario: k, alert: a})
			if a.At.After(last) {
				last = a.At
			}
		}
	}
	return out, g, last
}

// busy is what keeps the replay from quiescence: jobs queued or running, or results waiting to
// fold ("" quiescent).
func (e *renv) busy(t *testing.T) string {
	t.Helper()
	e.r.mu.Lock()
	queued, running := len(e.r.queue), len(e.r.running)
	e.r.mu.Unlock()
	pending := e.n(t, "SELECT count(*) FROM incident_origin_results")
	if queued == 0 && running == 0 && pending == 0 {
		return ""
	}
	return fmt.Sprintf("%d queued, %d running, %d results pending", queued, running, pending)
}

// TestStage1LagLoad is the gate (make load-rca-stage1-lag; skipped unless RCA_LAG_LOAD=enforce, no
// -race). RCA_LAG_REGRESS=1 makes every analysed run hold its worker 1.1 s: the gate must then
// fail at the lag check (T05-002).
func TestStage1LagLoad(t *testing.T) {
	if os.Getenv("RCA_LAG_LOAD") != "enforce" {
		t.Skip("load:rca-stage1-lag runs under RCA_LAG_LOAD=enforce (make load-rca-stage1-lag)")
	}
	regress := os.Getenv("RCA_LAG_REGRESS") == "1"
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			alerts, graph, last := lagCorpus()
			var e *renv
			e = newREnv(t, c, envOpts{graph: graph, topology: true, onCommit: true, runner: func(o *Options) {
				o.Sweep = lagSweep
				if regress {
					o.TestHook = func(stage string) {
						if stage == "analysed" {
							time.Sleep(1100 * time.Millisecond)
						}
					}
				}
			}})
			rules := make([]uuid.UUID, len(alerts))
			for i, a := range alerts {
				rules[i] = e.rule(t, "lag"+strconv.Itoa(a.scenario)+"-"+strconv.Itoa(i))
			}
			ctx, cancel := context.WithCancel(itestCtx(t))
			var wg sync.WaitGroup
			wg.Go(func() { e.r.Run(ctx) })
			t.Cleanup(func() {
				cancel()
				wg.Wait()
			})

			first := time.Date(2026, 12, 1, 12, 19, 39, 0, time.UTC)
			end := time.Date(2026, 12, 1, 12, 23, 0, 0, time.UTC).Add((lagScenarios - 1) * lagStagger)
			if last.After(end) {
				t.Fatalf("the corpus ends at %v, after the replay's end %v", last, end)
			}
			emitted := make([]bool, len(alerts))
			start := time.Now()
			// tick runs event second i in its wall-clock slot: the alerts due fire, then a grouper pass
			// and the sweep, as the leader's pass orders them.
			tick := func(i int) {
				t.Helper()
				slot := start.Add(time.Duration(i) * lagTick)
				if d := time.Since(slot); d > lagTick {
					t.Fatalf("pacing missed at tick %d by %v: the workload is distorted, rerun on an idle host", i, d-lagTick)
				}
				time.Sleep(time.Until(slot))
				now := first.Add(time.Duration(i) * time.Second)
				for j, a := range alerts {
					if !emitted[j] && !a.alert.At.After(now) {
						e.fire(t, rules[j], a.alert.Entity, a.alert.At)
						emitted[j] = true
					}
				}
				e.clock.Set(now)
				e.pass(t)
				if err := e.r.sweep(ctx, e.w); err != nil {
					t.Fatalf("sweep: %v", err)
				}
			}
			i := 0
			for ; !first.Add(time.Duration(i) * time.Second).After(end); i++ {
				tick(i)
			}
			// The tail: event time goes on (a result folds only once the frontier passes its stamp)
			// until two consecutive ticks end quiescent.
			calm, busy := 0, ""
			for n := 0; calm < 2 && n < lagTail; n, i = n+1, i+1 {
				tick(i)
				if busy = e.busy(t); busy == "" {
					calm++
				} else {
					calm = 0
				}
			}
			took := time.Since(start)

			// The gate first: the exported histogram's p99 (also when the tail did not settle, so a
			// backed-up queue fails here, T05-002).
			stat, ok, err := telemetry.JobLagWithin(e.reg, JobLagJob, 1, 0.99)
			e.logLag(t, took)
			if err != nil {
				t.Fatalf("dash_job_lag_seconds{job=\"rca1\"}: %v", err)
			}
			if !ok {
				t.Fatalf("dash_job_lag_seconds{job=\"rca1\"} p99 > 1 s: %d/%d within 1 s", stat.Within, stat.Count)
			}
			if calm < 2 {
				t.Fatalf("not quiescent %d ticks after the corpus's end (%s)", lagTail, busy)
			}
			t.Logf("dash_job_lag_seconds{job=\"rca1\"} p99 <= 1 s: %d/%d within 1 s", stat.Within, stat.Count)
			if stat.Count < lagMinRuns {
				t.Fatalf("%d observations, want at least %d (a vacuous gate)", stat.Count, lagMinRuns)
			}
			for _, out := range []Outcome{Timeout, Error, Ambiguous} {
				if v := counter(t, e.reg, "dash_rca_stage1_runs_total", string(out)); v != 0 {
					t.Errorf("%v %s runs, want none", v, out)
				}
			}
			if v := counter(t, e.reg, "dash_rca_stage1_dropped_total", ""); v != 0 {
				t.Errorf("%v jobs dropped, want none", v)
			}
			e.checkLagOutcome(t)
		})
	}
}

// logLag logs the histogram's buckets and the runs per outcome.
func (e *renv) logLag(t *testing.T, took time.Duration) {
	t.Helper()
	mfs, err := e.reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != telemetry.JobLagName {
			continue
		}
		for _, m := range mf.GetMetric() {
			h := m.GetHistogram()
			var b strings.Builder
			for _, bk := range h.GetBucket() {
				fmt.Fprintf(&b, " le=%g:%d", bk.GetUpperBound(), bk.GetCumulativeCount())
			}
			t.Logf("dash_job_lag_seconds count %d sum %.3fs, cumulative%s", h.GetSampleCount(), h.GetSampleSum(), b.String())
		}
	}
	var b strings.Builder
	for _, out := range outcomes {
		fmt.Fprintf(&b, " %s=%v", out, counter(t, e.reg, "dash_rca_stage1_runs_total", string(out)))
	}
	t.Logf("replay %v; stage-1 runs by outcome:%s", took.Round(time.Millisecond), b.String())
}

// checkLagOutcome checks the corpus's outcome, independent of the order the results folded in: per
// scenario k, exactly one open, unmerged incident holds all 14 of k's alerts as active members,
// with the origin of sK.psp-api's first episode; every other incident with a k alert is resolved
// and its merge chain ends at that incident; no incident holds alerts of two scenarios.
func (e *renv) checkLagOutcome(t *testing.T) {
	t.Helper()
	type inc struct {
		status, mergedInto, origin string
		scenarios                  map[string]bool
		active                     map[string]int
	}
	incs := map[string]*inc{}
	for _, row := range storetest.QueryRows(t, e.tdb.SuperURL, `SELECT id::text, status, coalesce(merged_into::text, ''),
		coalesce(origin_unit, '') FROM incidents`) {
		incs[row[0]] = &inc{status: row[1], mergedInto: row[2], origin: row[3], scenarios: map[string]bool{}, active: map[string]int{}}
	}
	for _, row := range storetest.QueryRows(t, e.tdb.SuperURL, `SELECT incident_id::text, substr(entity_key, 1, 3), active::text
		FROM incident_alerts`) {
		in, ok := incs[row[0]]
		if !ok {
			t.Fatalf("an alert of unknown incident %s", row[0])
		}
		in.scenarios[row[1]] = true
		if row[2] == "true" {
			in.active[row[1]]++
		}
	}
	// end follows id's merge chain to its end (at most len(incs) links).
	end := func(id string) string {
		for range len(incs) + 1 {
			in, ok := incs[id]
			if !ok || in.mergedInto == "" {
				return id
			}
			id = in.mergedInto
		}
		t.Fatalf("a merge cycle from %s", id)
		return ""
	}
	for id, in := range incs {
		if len(in.scenarios) > 1 {
			t.Errorf("incident %s holds alerts of scenarios %v", id, in.scenarios)
		}
	}
	day := time.Date(2026, 12, 1, 12, 19, 40, 0, time.UTC)
	for k := range lagScenarios {
		sk := fmt.Sprintf("s%02d", k)
		var open []string
		for id, in := range incs {
			if in.scenarios[sk] && in.status == "open" && in.mergedInto == "" {
				open = append(open, id)
			}
		}
		if len(open) != 1 {
			t.Errorf("%s: %d open, unmerged incidents, want 1", sk, len(open))
			continue
		}
		p := incs[open[0]]
		if p.active[sk] != 14 {
			t.Errorf("%s: the open incident has %d active members, want 14", sk, p.active[sk])
		}
		if want := unit(lagEntity(k, "psp-api"), day.Add(time.Duration(k)*lagStagger)); p.origin != want {
			t.Errorf("%s: origin %q, want %q", sk, p.origin, want)
		}
		for id, in := range incs {
			if id == open[0] || !in.scenarios[sk] {
				continue
			}
			if in.status != "resolved" || end(id) != open[0] {
				t.Errorf("%s: incident %s is %s and its merge chain ends at %s, want resolved into %s", sk, id, in.status, end(id), open[0])
			}
		}
	}
}
