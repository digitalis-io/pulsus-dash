//go:build itest

package rca

import (
	"bytes"
	"context"
	"errors"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// u0 is e1's unit for its episode from T0.
const u0 = "e2:e1@2026-12-01T10:00:00.000Z"

// cycle settles at now, runs the queued jobs, folds their results and runs the jobs the fold
// queued.
func (e *renv) cycle(t *testing.T, now time.Time) {
	t.Helper()
	e.settle(t, now)
	e.drain(t)
	e.step(t)
	e.drain(t)
}

// rows is the number of results and runs in every organisation.
func (e *renv) rows(t *testing.T) int64 {
	t.Helper()
	return e.n(t, "SELECT (SELECT count(*) FROM incident_origin_results) + (SELECT count(*) FROM incident_origin_runs)")
}

// runAsync runs stage 1 for id with w in a goroutine; the outcome arrives on the channel.
func (e *renv) runAsync(t *testing.T, w Writer, id uuid.UUID) <-chan Outcome {
	out := make(chan Outcome, 1)
	ctx := itestCtx(t)
	go func() {
		o, _ := e.r.RunOne(ctx, w, e.org, id)
		out <- o
	}()
	return out
}

// outcome is the run's outcome (failing the test after 30 s).
func outcome(t *testing.T, out <-chan Outcome) Outcome {
	t.Helper()
	select {
	case o := <-out:
		return o
	case <-time.After(30 * time.Second):
		t.Fatal("the run did not end")
		return ""
	}
}

// AI-001, T15-005: a run writes one result, fenced and timed by its clock, and its run record; the
// grouper folds it into the incident's origin and its member's role.
func TestStage1WritesOrigin(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			a := e.rule(t, "a")
			e.fire(t, a, "e1", T0)
			e.settle(t, at(1))
			i1 := e.incident(t, 1)
			e.clock.Set(at(2))
			if out := e.run(t, i1); out != Written {
				t.Fatalf("outcome %s, want written", out)
			}
			got := e.q(t, `SELECT unit || ' ' || entity_key || ' ' || explained::text || ' ' || (created_at = $1)::text || ' ' || (onset = $2)::text
				FROM incident_origin_results`, at(2), T0)
			if got != u0+" e1 {e1} true true" {
				t.Errorf("result %q, want %s on e1 explaining {e1}, created at the clock, onset T0", got, u0)
			}
			got = e.q(t, `SELECT fencing::text || ' ' || coalesce(unit, 'null') || ' ' || degraded::text || ' ' || engine_version || ' ' ||
				octet_length(inputs_hash)::text FROM incident_origin_runs WHERE incident_id = $1`, i1)
			if want := e.q(t, "SELECT $1::bigint::text", e.w.F.Token) + " " + u0 + " true s1-v2 32"; got != want {
				t.Errorf("run %q, want %q", got, want)
			}
			e.settle(t, at(3))
			got = e.q(t, `SELECT coalesce(i.origin_unit, 'null') || ' ' || a.role FROM incidents i JOIN incident_alerts a ON a.incident_id = i.id
				WHERE i.id = $1`, i1)
			if got != u0+" origin" {
				t.Errorf("folded %q, want %s and A's role origin", got, u0)
			}
			if n := e.n(t, "SELECT count(*) FROM incident_origin_results"); n != 0 {
				t.Errorf("%d results left, want the folded one deleted", n)
			}
		})
	}
}

// AI-001, AI-002: two analyses of the same inputs are equal; a run on unchanged inputs writes
// nothing; a new onset in scope, a changed graph and a new episode each write again.
func TestStage1Rerun(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{graph: chain("e1", "e2")})
			a, b := e.rule(t, "a"), e.rule(t, "b")
			e.fire(t, a, "e1", T0)
			e.settle(t, at(1))
			i1 := e.incident(t, 1)
			in1, c1, ok1, err1 := e.r.Analyse(itestCtx(t), e.org, i1)
			in2, c2, ok2, err2 := e.r.Analyse(itestCtx(t), e.org, i1)
			if err1 != nil || err2 != nil || !ok1 || !ok2 || len(c1) == 0 {
				t.Fatalf("analyse: %v %v %v %v %d candidates", err1, err2, ok1, ok2, len(c1))
			}
			if !reflect.DeepEqual(in1, in2) || !reflect.DeepEqual(c1, c2) || !bytes.Equal(in1.Hash(), in2.Hash()) {
				t.Errorf("two analyses differ:\n%+v %+v\n%+v %+v", in1, c1, in2, c2)
			}
			e.clock.Set(at(2))
			if out := e.run(t, i1); out != Written {
				t.Fatalf("first run %s, want written", out)
			}
			e.settle(t, at(3))
			if out := e.run(t, i1); out != Unchanged {
				t.Errorf("second run %s, want unchanged", out)
			}
			// An e2 instance becomes active (B on e2, one hop): a new onset in scope.
			e.fire(t, b, "e2", at(4))
			e.settle(t, at(5))
			if out := e.run(t, i1); out != Written {
				t.Errorf("after e2's onset %s, want written", out)
			}
			if got := e.results(t); got != u0+":e1:e1+e2" {
				t.Errorf("results %q, want %s explaining e1 and e2", got, u0)
			}
			e.settle(t, at(6))
			// The edge is removed: the scope changes.
			e.setGraph(mapGraph{})
			if out := e.run(t, i1); out != Written {
				t.Errorf("after the edge's removal %s, want written", out)
			}
			e.settle(t, at(7))
			// A re-enters: a new episode of e1 from T0+3m.
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, a, 1, "firing", "e1", at(3))
			if out := e.run(t, i1); out != Written {
				t.Errorf("after A's re-entry %s, want written", out)
			}
			if got, want := e.results(t), unit("e1", at(3))+":e1:e1"; got != want {
				t.Errorf("results %q, want %q", got, want)
			}
		})
	}
}

// Code review r1 #3, §4.3 row 3: an incident that reopens takes its member's new episode; an
// incident opened 71 minutes after the first onset, inside that episode, merges into it; when the
// episode ended first, it does not.
func TestStage1ReentryEpisode(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, ended := range []bool{false, true} {
			name := c.Name + "/live"
			if ended {
				name = c.Name + "/ended"
			}
			t.Run(name, func(t *testing.T) {
				e := newREnv(t, c, envOpts{onCommit: true})
				a, b := e.rule(t, "a"), e.rule(t, "b")
				e.fire(t, a, "e1", T0)
				e.cycle(t, at(1))
				i1 := e.incident(t, 1)
				if got := e.origin(t, i1); got != u0 {
					t.Fatalf("I1 origin %s, want %s", got, u0)
				}
				e.leave(t, a, "e1", at(5))
				e.cycle(t, at(6))
				e.fire(t, a, "e1", at(12))
				e.cycle(t, at(13))
				if got, want := e.origin(t, i1), unit("e1", at(12)); got != want {
					t.Fatalf("I1 origin after the re-entry %s, want %s", got, want)
				}
				want := "1:open:-,2:resolved:1"
				if ended {
					e.leave(t, a, "e1", at(70))
					e.cycle(t, at(70.5))
					want = "1:resolved:-,2:open:-"
				}
				e.fire(t, b, "e1", at(71))
				e.cycle(t, at(72))
				if got := e.merged(t); got != want {
					t.Errorf("A ended %v: incidents %s, want %s", ended, got, want)
				}
			})
		}
	}
}

// T16-042, §4.3 row 2: an incident on the entity of an open incident's live episode merges into it.
func TestStage1SameEntityMerge(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{onCommit: true})
			a, b := e.rule(t, "a"), e.rule(t, "b")
			e.fire(t, a, "e1", T0)
			e.cycle(t, at(1))
			e.fire(t, b, "e1", at(20))
			e.cycle(t, at(21))
			if got := e.merged(t); got != "1:open:-,2:resolved:1" {
				t.Errorf("incidents %s, want INC-2 merged into INC-1", got)
			}
			if got := e.origin(t, e.incident(t, 1)); got != u0 {
				t.Errorf("INC-1 origin %s, want %s", got, u0)
			}
		})
	}
}

// §4.3 row 4: an incident opened 90 minutes after the open incident's episode started does not
// see that onset (its window starts 60 minutes before it) and does not merge.
func TestStage1OldEpisodeNoMerge(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{onCommit: true})
			a, b := e.rule(t, "a"), e.rule(t, "b")
			e.fire(t, a, "e1", T0)
			e.cycle(t, at(1))
			e.fire(t, b, "e1", at(90))
			e.cycle(t, at(91))
			if got := e.merged(t); got != "1:open:-,2:open:-" {
				t.Errorf("incidents %s, want two open", got)
			}
			if got, want := e.origin(t, e.incident(t, 2)), unit("e1", at(90)); got != want {
				t.Errorf("INC-2 origin %s, want %s", got, want)
			}
		})
	}
}

// T11-003, issue #706: a resolved, a merged and another organisation's incident are not open; no
// row is written in either organisation.
func TestStage1NotOpen(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			a, b, cr := e.rule(t, "a"), e.rule(t, "b"), e.rule(t, "c")
			e.fire(t, a, "e1", T0)
			e.fire(t, b, "e2", at(0.5))
			e.settle(t, at(1))
			i1, i2 := e.incident(t, 1), e.incident(t, 2)
			e.leave(t, a, "e1", at(2))
			e.settle(t, at(3))
			if out := e.run(t, i1); out != NotOpen {
				t.Errorf("resolved: %s, want not_open", out)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE incidents SET status = 'resolved', resolved_at = $2, merged_into = $3 WHERE id = $1", i2, at(3), i1)
			if out := e.run(t, i2); out != NotOpen {
				t.Errorf("merged: %s, want not_open", out)
			}
			e.fire(t, cr, "e3", at(4))
			e.settle(t, at(5))
			i3 := e.incident(t, 3)
			org2 := uuid.New()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-2', 'Org 2')", org2)
			if out, _ := e.r.RunOne(itestCtx(t), e.w, core.OrgID(org2), i3); out != NotOpen {
				t.Errorf("another organisation: %s, want not_open", out)
			}
			if n := e.rows(t); n != 0 {
				t.Errorf("%d result and run rows, want none", n)
			}
		})
	}
}

// Plan r4: a run whose inputs hash matches but whose unit is not the incident's applied origin
// writes again; once folded, the next run is unchanged.
func TestUnchangedNeedsUnit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			a := e.rule(t, "a")
			e.fire(t, a, "e1", T0)
			e.settle(t, at(1))
			i1 := e.incident(t, 1)
			in, _, _, err := e.r.Analyse(itestCtx(t), e.org, i1)
			if err != nil {
				t.Fatal(err)
			}
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incident_origin_runs (org_id, incident_id, inputs_hash, engine_version, degraded, unit, fencing)
				VALUES ($1, $2, $3, 's1-v2', true, $4, $5)`, uuid.UUID(e.org), i1, in.Hash(), u0, e.w.F.Token)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE incidents SET origin_unit = 'x', origin_at = $2 WHERE id = $1", i1, at(1))
			e.clock.Set(at(2))
			if out := e.run(t, i1); out != Written {
				t.Fatalf("outcome %s, want written", out)
			}
			if got := e.results(t); got != u0+":e1:e1" {
				t.Errorf("results %q", got)
			}
			e.settle(t, at(3))
			if got := e.origin(t, i1); got != u0 {
				t.Errorf("origin %s, want %s", got, u0)
			}
			if out := e.run(t, i1); out != Unchanged {
				t.Errorf("next run %s, want unchanged", out)
			}
		})
	}
}

// Code review r1 #7: an incident resolved by a human, or merged, while its run analysed is not
// written to.
func TestStage1StaleSnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, how := range []string{"human", "merged"} {
			t.Run(c.Name+"/"+how, func(t *testing.T) {
				e := newREnv(t, c, envOpts{})
				a, b := e.rule(t, "a"), e.rule(t, "b")
				e.fire(t, a, "e1", T0)
				e.fire(t, b, "e9", at(0.5))
				e.settle(t, at(1))
				i1, i2 := e.incident(t, 1), e.incident(t, 2)
				wait, release := e.pauseAt(t, "analysed")
				defer release()
				out := e.runAsync(t, e.w, i1)
				wait()
				if how == "human" {
					storetest.Exec(t, e.tdb.SuperURL, "UPDATE incidents SET status = 'resolved', resolved_at = $2, resolved_by = gen_random_uuid() WHERE id = $1", i1, at(1))
				} else {
					storetest.Exec(t, e.tdb.SuperURL, "UPDATE incidents SET status = 'resolved', resolved_at = $2, merged_into = $3 WHERE id = $1", i1, at(1), i2)
				}
				release()
				if o := outcome(t, out); o != NotOpen {
					t.Errorf("outcome %s, want not_open", o)
				}
				if n := e.rows(t); n != 0 {
					t.Errorf("%d result and run rows, want none", n)
				}
			})
		}
	}
}

// Code review r3 R1-7 (ADR-0082 A): a result whose origin episode ended after the run checked it is
// discarded at fold: obsolete, deleted, no merge, no origin.
func TestFoldValidatesOrigin(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			a, b := e.rule(t, "a"), e.rule(t, "b")
			e.fire(t, a, "e1", T0)
			e.settle(t, at(1))
			i1 := e.incident(t, 1)
			e.clock.Set(at(2))
			if out := e.run(t, i1); out != Written {
				t.Fatalf("I1: %s", out)
			}
			e.settle(t, at(3))
			e.fire(t, b, "e1", at(20))
			e.settle(t, at(21))
			if got := e.merged(t); got != "1:open:-,2:open:-" {
				t.Fatalf("incidents %s, want two open", got)
			}
			i2 := e.incident(t, 2)
			e.onStage("before-commit", func() { incidentstest.Ended(t, e.tdb.SuperURL, e.org, a, 1, "normal", at(21)) })
			e.clock.Set(at(22))
			if out := e.run(t, i2); out != Written {
				t.Fatalf("I2: %s, want written", out)
			}
			e.settle(t, at(23))
			if v := counter(t, e.reg, "dash_alerting_incident_origin_obsolete_total", ""); v != 1 {
				t.Errorf("obsolete %v, want 1", v)
			}
			if got := e.results(t); got != "" {
				t.Errorf("results %q, want the obsolete one deleted", got)
			}
			if got := e.merged(t); got != "1:open:-,2:open:-" {
				t.Errorf("incidents %s, want no merge", got)
			}
			if got := e.origin(t, i2); got != "null" {
				t.Errorf("I2 origin %s, want none", got)
			}
		})
	}
}

// Code review r3 R2-1 (ADR-0082 A, B): a run with no candidate while a result is pending writes a
// clear; the pending result is obsolete at fold, the clear folds; the next sweep is unchanged.
func TestPendingThenNoCandidate(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			a := e.rule(t, "a")
			e.fire(t, a, "e1", T0)
			e.settle(t, at(1))
			i1 := e.incident(t, 1)
			e.clock.Set(at(2))
			if out := e.run(t, i1); out != Written {
				t.Fatalf("first: %s", out)
			}
			incidentstest.Ended(t, e.tdb.SuperURL, e.org, a, 1, "normal", at(2))
			if out := e.run(t, i1); out != Cleared {
				t.Fatalf("no candidate with a result pending: %s, want cleared", out)
			}
			if got := e.results(t); got != u0+":e1:e1,:-:" {
				t.Errorf("results %q, want the result then a clear", got)
			}
			e.settle(t, at(3))
			if v := counter(t, e.reg, "dash_alerting_incident_origin_obsolete_total", ""); v != 1 {
				t.Errorf("obsolete %v, want 1", v)
			}
			if got := e.results(t) + "|" + e.origin(t, i1) + "|" + e.merged(t); got != "|null|1:open:-" {
				t.Errorf("after the fold %q, want no results, no origin, INC-1 open", got)
			}
			before := counter(t, e.reg, "dash_rca_stage1_runs_total", "unchanged")
			if err := e.r.sweep(itestCtx(t), e.w); err != nil {
				t.Fatal(err)
			}
			e.drain(t)
			if v := counter(t, e.reg, "dash_rca_stage1_runs_total", "unchanged"); v != before+1 {
				t.Errorf("unchanged %v after the sweep, want %v", v, before+1)
			}
		})
	}
}

// Code review r3 R2-1: a clear pending for an incident that merges first is ignored; the
// survivor's sweep run ends with its live origin, then unchanged.
func TestClearRacesMerge(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			a, b := e.rule(t, "a"), e.rule(t, "b")
			e.fire(t, a, "e1", T0)
			e.settle(t, at(1))
			i1 := e.incident(t, 1)
			e.clock.Set(at(2))
			if out := e.run(t, i1); out != Written {
				t.Fatalf("I1: %s", out)
			}
			e.settle(t, at(3))
			e.fire(t, b, "e1", at(20))
			e.settle(t, at(21))
			i2 := e.incident(t, 2)
			e.clock.Set(at(22))
			if out := e.run(t, i2); out != Written {
				t.Fatalf("I2: %s", out)
			}
			incidentstest.WriteOrigin(t, e.tdb.SuperURL, e.org, i2, "", "", nil, at(22).Add(time.Second))
			e.settle(t, at(23))
			if got := e.merged(t) + "|" + e.results(t) + "|" + e.origin(t, i1); got != "1:open:-,2:resolved:1||"+u0 {
				t.Fatalf("after the fold %q, want INC-2 merged, the clear ignored and INC-1's origin kept", got)
			}
			for range 2 {
				if err := e.r.sweep(itestCtx(t), e.w); err != nil {
					t.Fatal(err)
				}
				e.drain(t)
				e.step(t)
			}
			if got := e.origin(t, i1); got != u0 {
				t.Errorf("INC-1 origin %s, want %s", got, u0)
			}
			before := counter(t, e.reg, "dash_rca_stage1_runs_total", "unchanged")
			if out := e.run(t, i1); out != Unchanged {
				t.Errorf("INC-1's next run %s, want unchanged", out)
			}
			if v := counter(t, e.reg, "dash_rca_stage1_runs_total", "unchanged"); v != before+1 {
				t.Errorf("unchanged %v, want %v", v, before+1)
			}
		})
	}
}

// The write's early-out: a member that joins while the run analysed changes the inputs: stale,
// nothing written, the job queued again.
func TestStage1StaleInputs(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			a, b := e.rule(t, "a"), e.rule(t, "b")
			e.fire(t, a, "e1", T0)
			e.settle(t, at(1))
			i1 := e.incident(t, 1)
			wait, release := e.pauseAt(t, "analysed")
			defer release()
			out := e.runAsync(t, e.w, i1)
			wait()
			// B on e1, whose episode started before A's, joins INC-1.
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, b, 1, "firing", "e1", at(-1))
			incidentstest.Emit(t, e.tdb.SuperURL, e.org, incidentstest.Event{Rule: b, Series: 1, To: "firing", At: at(0.5), Entity: "e1"})
			e.settle(t, at(1.5))
			if got := e.q(t, "SELECT count(*)::text FROM incident_alerts WHERE incident_id = $1 AND active", i1); got != "2" {
				t.Fatalf("INC-1 has %s active members, want B joined", got)
			}
			release()
			if o := outcome(t, out); o != Stale {
				t.Errorf("outcome %s, want stale", o)
			}
			if n := e.rows(t); n != 0 {
				t.Errorf("%d result and run rows, want none", n)
			}
			if q := e.r.queued(); !slices.ContainsFunc(q, func(k key) bool { return k.id == i1 }) {
				t.Errorf("queue %v, want INC-1 queued again", q)
			}
		})
	}
}

// T15-007, code review r2 #1: a run with no candidate clears the origin; the cleared incident takes
// no join by its old origin and merges with nothing.
func TestStage1Clear(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{graph: chain("e1", "e2"), topology: true})
			a, b := e.rule(t, "a"), e.rule(t, "b")
			e.fire(t, a, "e1", T0)
			e.settle(t, at(1))
			i1 := e.incident(t, 1)
			e.clock.Set(at(2))
			if out := e.run(t, i1); out != Written {
				t.Fatalf("first: %s", out)
			}
			e.settle(t, at(3))
			incidentstest.Ended(t, e.tdb.SuperURL, e.org, a, 1, "nodata", at(3))
			e.clock.Set(at(4))
			if out := e.run(t, i1); out != Cleared {
				t.Fatalf("no candidate: %s, want cleared", out)
			}
			e.settle(t, at(5))
			got := e.q(t, `SELECT (i.origin_unit IS NULL AND i.origin_entity_key IS NULL AND i.origin_explained IS NULL AND i.origin_at IS NULL)::text
				|| ' ' || a.role FROM incidents i JOIN incident_alerts a ON a.incident_id = i.id WHERE i.id = $1`, i1)
			if got != "true none" {
				t.Errorf("INC-1 %q, want no origin and A's role none", got)
			}
			e.fire(t, b, "e2", at(6))
			e.settle(t, at(7))
			e.clock.Set(at(8))
			if out := e.run(t, e.incident(t, 2)); out != Written {
				t.Errorf("INC-2: %s, want written", out)
			}
			e.settle(t, at(9))
			if got := e.merged(t); got != "1:open:-,2:open:-" {
				t.Errorf("incidents %s, want B in a new INC-2 and no merge", got)
			}
		})
	}
}

// T16-006: a run that analysed in term 1 and writes after a takeover is fenced and writes nothing;
// term 2 writes.
func TestStage1Takeover(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			a := e.rule(t, "a")
			e.fire(t, a, "e1", T0)
			e.settle(t, at(1))
			i1 := e.incident(t, 1)
			wait, release := e.pauseAt(t, "analysed")
			defer release()
			out := e.runAsync(t, e.w, i1)
			wait()
			e.w = &incidentstest.Writer{DB: e.db, F: incidentstest.Lease(t, e.tdb.SuperURL)}
			release()
			if o := outcome(t, out); o != Fenced {
				t.Errorf("term 1: %s, want fenced", o)
			}
			if n := e.rows(t); n != 0 {
				t.Errorf("%d rows after the fenced run, want none", n)
			}
			if out := e.run(t, i1); out != Written {
				t.Errorf("term 2: %s, want written", out)
			}
		})
	}
}

// lostCommit is a writer whose commit succeeds but reports an error (the connection dropped after
// COMMIT was sent).
type lostCommit struct{ *incidentstest.Writer }

func (w lostCommit) Write(ctx context.Context, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error {
	if err := w.Writer.Write(ctx, org, fn); err != nil {
		return err
	}
	return errors.New("connection lost after COMMIT")
}

// Code review r1 #8, T15-005: no write starts after 3 s (a slow graph); a write that cannot finish
// in its budget writes nothing; a commit whose outcome is unknown is ambiguous and reconciled.
func TestStage1Deadline(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name+"/graph", func(t *testing.T) {
			e := newREnv(t, c, envOpts{graph: chain("e1"), runner: func(o *Options) {
				o.Graph = func(ctx context.Context, _ core.OrgID) (incidents.Graph, error) {
					select {
					case <-time.After(3500 * time.Millisecond):
					case <-ctx.Done():
					}
					return chain("e1"), nil
				}
			}})
			a := e.rule(t, "a")
			e.fire(t, a, "e1", T0)
			e.settle(t, at(1))
			if out := e.run(t, e.incident(t, 1)); out != Timeout {
				t.Errorf("slow graph: %s, want timeout", out)
			}
			if n := e.rows(t); n != 0 {
				t.Errorf("%d rows, want none", n)
			}
		})
		t.Run(c.Name+"/locked", func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			a := e.rule(t, "a")
			e.fire(t, a, "e1", T0)
			e.settle(t, at(1))
			i1 := e.incident(t, 1)
			e.clock.Set(at(2))
			if out := e.run(t, i1); out != Written {
				t.Fatalf("first: %s", out)
			}
			commit := storetest.InTx(t, e.tdb.SuperURL, "SELECT 1 FROM incident_origin_runs FOR UPDATE")
			start := time.Now()
			out := e.run(t, i1)
			took := time.Since(start)
			commit()
			if out != Timeout || took > Budget+time.Second {
				t.Errorf("run row locked: %s after %v, want timeout within the budget", out, took)
			}
			if n := e.n(t, "SELECT count(*) FROM incident_origin_results"); n != 1 {
				t.Errorf("%d results, want only the first", n)
			}
			if out := e.run(t, i1); out != Written {
				t.Errorf("after the release: %s, want written", out)
			}
		})
		t.Run(c.Name+"/ambiguous", func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			a := e.rule(t, "a")
			e.fire(t, a, "e1", T0)
			e.settle(t, at(1))
			i1 := e.incident(t, 1)
			e.clock.Set(at(2))
			if out, _ := e.r.RunOne(itestCtx(t), lostCommit{e.w}, e.org, i1); out != Ambiguous {
				t.Fatalf("lost commit: %s, want ambiguous", out)
			}
			if n := e.n(t, "SELECT count(*) FROM incident_origin_results"); n != 1 {
				t.Errorf("%d results, want the committed one", n)
			}
			e.settle(t, at(3))
			if out := e.run(t, i1); out != Unchanged {
				t.Errorf("next run %s, want unchanged", out)
			}
			if got := e.origin(t, i1) + "|" + e.results(t); got != u0+"|" {
				t.Errorf("after %q, want one result folded", got)
			}
		})
	}
}

// Code review r1 #5, r2 #2: the sweep queues every open incident within ⌈open/Page⌉ sweeps, plus
// one per drop: a full queue stops the page where it is; EndTerm starts again from number 1.
func TestStage1Sweep(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{runner: func(o *Options) { o.Queue, o.Page = 300, 200 }})
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
				SELECT $1, gen_random_uuid(), n, 'i' || n, 'SEV2', 'open', $2, $2, $2 FROM generate_series(1, 1205) n`, uuid.UUID(e.org), T0)
			number := map[uuid.UUID]int{}
			for _, row := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT id::text, number::text FROM incidents") {
				var n int
				for _, ch := range row[1] {
					n = n*10 + int(ch-'0')
				}
				number[uuid.MustParse(row[0])] = n
			}
			// sweep runs one sweep and returns the incident numbers it queued, then drains.
			sweep := func() []int {
				t.Helper()
				before := map[key]bool{}
				for _, k := range e.r.queued() {
					before[k] = true
				}
				if err := e.r.sweep(itestCtx(t), e.w); err != nil {
					t.Fatal(err)
				}
				var got []int
				for _, k := range e.r.queued() {
					if n, ok := number[k.id]; ok && !before[k] {
						got = append(got, n)
					}
				}
				e.drain(t)
				return got
			}
			seen := map[int]int{}
			for s := 1; s <= 7; s++ {
				for _, n := range sweep() {
					seen[n]++
				}
			}
			for n := 1; n <= 1205; n++ {
				if seen[n] != 1 {
					t.Fatalf("plain: incident %d queued %d times in sweeps 1 to 7, want once", n, seen[n])
				}
			}
			// The full case, from a new term: 250 other jobs fill the queue before sweep 2.
			e.r.EndTerm()
			seen = map[int]int{}
			for _, n := range sweep() {
				seen[n]++
			}
			others := make([]uuid.UUID, 250)
			for i := range others {
				others[i] = uuid.New()
			}
			e.r.Enqueue(e.w, e.org, others)
			got := sweep()
			if len(got) != 50 || got[0] != 201 || got[49] != 250 {
				t.Fatalf("full: sweep 2 queued %d (%v…), want 50 from 201 to 250", len(got), got[:min(3, len(got))])
			}
			for _, n := range got {
				seen[n]++
			}
			for s := 3; s <= 8; s++ {
				for _, n := range sweep() {
					if s <= 7 && seen[n] > 0 {
						t.Errorf("full: incident %d queued again in sweep %d", n, s)
					}
					seen[n]++
				}
			}
			for n := 1; n <= 1205; n++ {
				if seen[n] == 0 {
					t.Fatalf("full: incident %d not queued by sweep 8", n)
				}
			}
			e.r.EndTerm()
			if got := sweep(); len(got) == 0 || got[0] != 1 {
				t.Errorf("after EndTerm the sweep queued %v…, want from 1", got[:min(3, len(got))])
			}
		})
	}
}

// SCN-006 (seam), AI-039: the storyboard's 14 alerts with real stage-1 results on the fixture
// graph: INC-2, INC-3 and INC-4 open on one-hop entities and merge into INC-1 at their results;
// INC-1 ends with 14 active members, its origin psp-api's first episode.
func TestStage1Storyboard(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newREnv(t, c, envOpts{graph: chain("gateway", "checkout", "payments", "psp-api"), topology: true, onCommit: true})
			alerts := incidentstest.StoryboardAlerts()
			rules := make([]uuid.UUID, len(alerts))
			for i := range alerts {
				rules[i] = e.rule(t, "s"+string(rune('a'+i)))
			}
			emitted := make([]bool, len(alerts))
			end := time.Date(2026, 12, 1, 12, 23, 0, 0, time.UTC)
			for now := time.Date(2026, 12, 1, 12, 19, 39, 0, time.UTC); !now.After(end); now = now.Add(time.Second) {
				for i, a := range alerts {
					if !emitted[i] && !a.At.After(now) {
						e.fire(t, rules[i], a.Entity, a.At)
						emitted[i] = true
					}
				}
				e.clock.Set(now)
				e.pass(t)
				e.drain(t)
			}
			if got := e.merged(t); got != "1:open:-,2:resolved:1,3:resolved:1,4:resolved:1" {
				t.Errorf("incidents %s, want INC-2 to INC-4 merged into INC-1", got)
			}
			got := e.q(t, `SELECT count(*) FILTER (WHERE a.active)::text || ' ' || count(*) FILTER (WHERE a.role = 'origin')::text || ' ' ||
				count(*) FILTER (WHERE a.role = 'victim')::text FROM incident_alerts a JOIN incidents i ON i.id = a.incident_id WHERE i.number = 1`)
			if got != "14 3 11" {
				t.Errorf("INC-1 active, origin, victim = %s, want 14 3 11", got)
			}
			if got := e.origin(t, e.incident(t, 1)); got != "e7:psp-api@2026-12-01T12:19:40.000Z" {
				t.Errorf("INC-1 origin %s", got)
			}
			// T06 §7 (#721): every run the queue started is one dash_job_lag_seconds{job="rca1"}
			// observation.
			var runs float64
			for _, out := range outcomes {
				runs += counter(t, e.reg, "dash_rca_stage1_runs_total", string(out))
			}
			if n, _, _ := lagSeries(t, e.reg); runs == 0 || float64(n) != runs {
				t.Errorf("dash_job_lag_seconds_count %d, want the %v stage-1 runs (> 0)", n, runs)
			}
		})
	}
}

// Code review r1 #2: a sweep blocked on a lock, or on the pool, returns within its 2 s budget
// without an error; the cut is counted once; the next pass resumes where it stopped, before the
// sweep interval.
func TestStage1SweepBudget(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name+"/lock", func(t *testing.T) {
			e := newREnv(t, c, envOpts{runner: func(o *Options) { o.Sweep = time.Hour }})
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
				SELECT $1, gen_random_uuid(), n, 'i' || n, 'SEV2', 'open', $2, $2, $2 FROM generate_series(1, 3) n`, uuid.UUID(e.org), T0)
			commit := storetest.InTx(t, e.tdb.SuperURL, "LOCK TABLE incidents IN ACCESS EXCLUSIVE MODE")
			ctx, cancel := context.WithTimeout(itestCtx(t), 10*time.Second)
			defer cancel()
			start := time.Now()
			err := e.r.sweep(ctx, e.w)
			took := time.Since(start)
			commit()
			if err != nil || took > SweepBudget+time.Second {
				t.Fatalf("blocked sweep: %v after %v, want nil within the %v budget", err, took, SweepBudget)
			}
			if v := counter(t, e.reg, "dash_rca_stage1_sweep_cut_total", ""); v != 1 {
				t.Errorf("sweep cuts %v, want 1", v)
			}
			if err := e.r.sweep(itestCtx(t), e.w); err != nil {
				t.Fatal(err)
			}
			if q := e.r.queued(); len(q) != 3 {
				t.Errorf("the next pass queued %d, want the 3 open incidents (resumed before the 1 h interval)", len(q))
			}
		})
		t.Run(c.Name+"/pool", func(t *testing.T) {
			e := newREnv(t, c, envOpts{})
			db, err := store.Open(itestCtx(t), e.tdb.AppURL, 1)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			r, err := New(Options{DB: db, Sweep: time.Nanosecond, Registerer: prometheus.NewRegistry()})
			if err != nil {
				t.Fatal(err)
			}
			held, release := make(chan struct{}), make(chan struct{})
			go func() {
				_ = db.Tx(context.Background(), e.org, func(context.Context, *store.OrgTx) error {
					close(held)
					<-release
					return nil
				})
			}()
			<-held
			ctx, cancel := context.WithTimeout(itestCtx(t), 10*time.Second)
			defer cancel()
			start := time.Now()
			err = r.sweep(ctx, e.w)
			took := time.Since(start)
			close(release)
			if err != nil || took > SweepBudget+time.Second {
				t.Errorf("sweep waiting on the pool: %v after %v, want nil within the %v budget", err, took, SweepBudget)
			}
		})
	}
}
