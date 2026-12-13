//go:build itest

package dispatch

import (
	"context"
	"maps"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/ruleyaml"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// evalStart is where the held evaluator clock of these itests starts: now, but at least one rule
// interval (30 s) and a second inside the current UTC day, whose partitions a fresh database has
// (the tick grid rounds down, so a start just after midnight would land in yesterday). The
// dispatcher's clock runs 5 minutes ahead of the wall clock, so every tick is in its past.
func evalStart() time.Time {
	now := time.Now().UTC()
	return maxTime(now, now.Truncate(24*time.Hour).Add(31*time.Second))
}

// TestPausedRuleHoldsNotifications (#616): while the rule is paused no deadline sends, not a
// repeat and not the resolution that ended before the pause; the pause event holds the firing
// episode open, so a resume into firing is the same identity and is not sent again; after the
// resume the group decides as before (all_resolved when the series resolves).
func TestPausedRuleHoldsNotifications(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: 2 * time.Second})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.emit(t, e.org, r, 2, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second) // delivered before the pause (a paused rule's jobs are held)
			// Series 2 resolves; the pause lands before the next deadline could send it.
			e.emit(t, e.org, r, 2, "resolved", t0.Add(ms2(500)), time.Time{})
			e.pauseAt(t, r, t0.Add(ms2(550)))
			e.emit(t, e.org, r, 1, "paused", t0.Add(ms2(600)), time.Time{})
			for s := 1; s <= 6; s++ { // past several deadlines and the repeat interval
				e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+ms2(200)))
			}
			if got := reasons(e.nflog(t, e.org), true); got != "first" {
				t.Fatalf("nflog while paused: %s, want first only", got)
			}
			if n := e.n(t, "SELECT count(*) FROM notify_alerts WHERE ends_at IS NULL"); n != 1 {
				t.Fatalf("%d open episodes while paused, want 1 (series 1 held)", n)
			}
			e.resumeAt(t, r, t0.Add(ms2(6900)))
			e.emit(t, e.org, r, 1, "firing", t0.Add(ms2(7000)), time.Time{})
			e.settleAt(t, r, t0.Add(ms2(7000))) // the resumed tick settles the span
			e.passAt(t, d, w, t0.Add(ms2(7200)))
			rows := e.nflog(t, e.org)
			if got := reasons(rows, true); got != "first,some_resolved" {
				t.Fatalf("nflog after resume: %s, want first,some_resolved (series 2 only)\n%s", got, fmtRows(rows))
			}
			if len(rows[1].Firing) != 1 || len(rows[1].Resolved) != 1 || !slices.Contains(rows[0].Firing, rows[1].Firing[0]) {
				t.Fatalf("after resume: firing %v resolved %v, want series 1 with its original start, series 2 resolved", rows[1].Firing, rows[1].Resolved)
			}
			e.emit(t, e.org, r, 1, "resolved", t0.Add(ms2(8000)), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(8200)))
			if got := reasons(e.nflog(t, e.org), false); got != "first,some_resolved,all_resolved" {
				t.Fatalf("nflog %s, want first,some_resolved,all_resolved", got)
			}
			e.rc.Wait(t, 3, 15*time.Second)
			e.quiet(t, 3, 300*time.Millisecond)
		})
	}
}

// TestPauseResumeEvaluator (#616 acceptance): with the real evaluator and dispatcher, a firing
// rule notifies once; after POST pause the next tick runs no query and moves the instance to
// Paused, and no deadline notifies; after POST resume the next tick evaluates from Normal back to
// Firing with no duplicate notification, and the later resolution is sent once.
func TestPauseResumeEvaluator(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			// The evaluator's clock is held and moved one tick at a time from now; the dispatcher's
			// clock runs 5 minutes ahead, so every tick is in its past. (Not the other way round: a
			// tick before today's UTC midnight has no partition in a fresh database.)
			ev := &clock{}
			ev.Set(evalStart())
			e.clock.Real()
			e.clock.Add(5 * time.Minute)
			src := &switchSource{firing: map[uuid.UUID]bool{}, n: 1}
			fs := &evaltest.FakeSource{Fn: src.fn}
			n := e.startNode(t, pnodeOpts{name: "a", src: fs, evalClock: ev.Now, timing: Timing{GroupWait: ms2(200), GroupInterval: time.Second,
				RepeatInterval: time.Hour}})
			waitFor(t, 20*time.Second, "leading", n.leading)
			r := e.evalRule(t, "pause-resume")
			uid := e.q("SELECT uid FROM alert_rules WHERE id = $1", r)
			src.set(r, true)
			events := func(where string) int {
				return e.n(t, "SELECT count(*) FROM alert_events WHERE rule_id = $1 AND "+where, r)
			}
			waitFor(t, 30*time.Second, "the firing event", func() bool { return events("body->>'to' = 'firing'") == 1 })
			e.rc.Wait(t, 1, 15*time.Second)
			// next advances the evaluator's clock just past the tick after the last evaluated one and
			// waits until it is committed.
			next := func(what string) {
				t.Helper()
				last, err := time.Parse(time.RFC3339Nano, e.q(`SELECT to_char(last_eval_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
					FROM alert_rules WHERE id = $1`, r))
				if err != nil {
					t.Fatal(err)
				}
				tick := last.Add(30 * time.Second)
				ev.Set(tick.Add(100 * time.Millisecond))
				waitFor(t, 30*time.Second, what, func() bool {
					return e.q("SELECT (last_eval_at >= $2::timestamptz)::text FROM alert_rules WHERE id = $1", r, tick) == "true"
				})
			}
			svc := rules.New(e.db, nil)
			rc := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-pause", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
			res, err := svc.SetPaused(itestCtx(t), rc, uid, 1, core.PauseOn)
			if err != nil || !res.Changed || !res.Rule.Paused {
				t.Fatalf("pause: %+v, %v", res, err)
			}
			time.Sleep(time.Second) // the evaluator's cache refresh (NOTIFY, debounced 100 ms)
			calls := fs.CallsOf(r)
			next("the paused tick")
			if got := events("body->>'to' = 'paused'"); got != 1 {
				t.Fatalf("%d paused events, want 1", got)
			}
			if got := e.q("SELECT state FROM alert_instances WHERE rule_id = $1", r); got != "paused" {
				t.Fatalf("instance state %s, want paused", got)
			}
			next("a second paused tick")
			if got := fs.CallsOf(r); got != calls {
				t.Fatalf("%d queries while paused, want none", got-calls)
			}
			n.waitPasses(t, 2)
			time.Sleep(1500 * time.Millisecond) // past a group interval
			n.waitPasses(t, 2)
			if got := e.rc.Count(); got != 1 {
				t.Fatalf("%d notifications after the pause, want 1 (the first only)", got)
			}
			res, err = svc.SetPaused(itestCtx(t), rc, uid, res.Rule.ETag, core.PauseOff)
			if err != nil || !res.Changed || res.Rule.Paused {
				t.Fatalf("resume: %+v, %v", res, err)
			}
			time.Sleep(time.Second)
			next("the resumed tick")
			if got := fs.CallsOf(r); got != calls+1 {
				t.Fatalf("%d queries at the resumed tick, want 1", got-calls)
			}
			if got := events("body->>'from' = 'paused' AND body->>'to' = 'firing'"); got != 1 {
				t.Fatalf("%d paused→firing events, want 1", got)
			}
			if got := e.q(`SELECT (s.settled_at = a.last_eval_at AND s.settled_at > s.resumed_at AND s.paused_at < s.resumed_at)::text
				FROM rule_pause_spans s JOIN alert_rules a ON a.id = s.rule_id WHERE s.rule_id = $1`, r); got != "true" {
				t.Fatalf("the span is not settled at the first resumed tick: %s", e.q(`SELECT paused_at::text || ' ' || resumed_at::text || ' ' ||
					coalesce(settled_at::text, 'NULL') FROM rule_pause_spans WHERE rule_id = $1`, r))
			}
			n.waitPasses(t, 2)
			time.Sleep(1500 * time.Millisecond)
			n.waitPasses(t, 2)
			if got := e.rc.Count(); got != 1 {
				t.Fatalf("%d notifications after the resume, want 1 (no duplicate)", got)
			}
			src.set(r, false)
			next("the resolving tick")
			ps := e.rc.Wait(t, 2, 15*time.Second)
			e.quiet(t, 2, 1500*time.Millisecond)
			bodies := posted(t, ps)
			a0, a1 := alertsOf(bodies[0]), alertsOf(bodies[1])
			if bodies[0]["notificationReason"] != "first" || bodies[1]["notificationReason"] != "all_resolved" || len(a0) != 1 || len(a1) != 1 ||
				a0[0]["startsAt"] != a1[0]["startsAt"] {
				t.Fatalf("posts %v / %v, want first then all_resolved of the same alert", bodies[0], bodies[1])
			}
		})
	}
}

// TestPauseKeepsReceiverAndLineage (#632 review r1 #6): a default receiver switch during the pause
// is not acted on while the rule is paused: no reset row, the lineage stays open and the group
// keeps its recorded receiver and revisions; the first deadline after the resume reconciles it
// (the old lineage reset, a first to the new default).
func TestPauseKeepsReceiverAndLineage(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			a := e.cp(t, e.org, "cp-a", true)
			b := e.cp(t, e.org, "cp-b", false)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Hour})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.pauseAt(t, r, t0.Add(ms2(450)))
			e.emit(t, e.org, r, 1, "paused", t0.Add(ms2(500)), time.Time{})
			e.setDefault(t, e.org, a, false)
			e.setDefault(t, e.org, b, true)
			rev := e.q("SELECT coalesce(route_revision::text, 'NULL') FROM notify_groups WHERE rule_id = $1", r)
			for s := 1; s <= 4; s++ {
				e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+ms2(200)))
			}
			rows := e.nflog(t, e.org)
			if len(rows) != 1 || rows[0].Reason != "first" || rows[0].Closed != nil {
				t.Fatalf("nflog while paused: %s, want the one open first", fmtRows(rows))
			}
			if got := e.q("SELECT receiver::text || '/' || coalesce(route_revision::text, 'NULL') FROM notify_groups WHERE rule_id = $1", r); got != a.String()+"/"+rev {
				t.Fatalf("group receiver/revision %s, want %s/%s (kept while paused)", got, a, rev)
			}
			e.resumeAt(t, r, t0.Add(ms2(4900)))
			e.settleAt(t, r, t0.Add(ms2(5000)))
			e.passAt(t, d, w, t0.Add(ms2(5200)))
			rows = e.nflog(t, e.org)
			got := map[string]int{}
			for _, x := range rows {
				got[x.Reason+"@"+x.Receiver]++
			}
			want := map[string]int{"first@" + a.String(): 1, "reset@" + a.String(): 1, "first@" + b.String(): 1}
			if !maps.Equal(got, want) {
				t.Fatalf("nflog after the resume: %s, want first (a), reset (a) and first (b)", fmtRows(rows))
			}
		})
	}
}

// TestResumeNoStaleRepeat (#632 review r1 #5): after a pause longer than the repeat interval, a
// resume and a due deadline before the first resumed evaluation send nothing (the held episode
// stays ineligible until that evaluation is folded); the evaluation finds the condition cleared,
// and the receiver gets only the resolution.
func TestResumeNoStaleRepeat(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			ev := &clock{}
			ev.Set(evalStart())
			e.clock.Real()
			e.clock.Add(5 * time.Minute) // every tick is in the dispatcher's past (see TestPauseResumeEvaluator)
			src := &switchSource{firing: map[uuid.UUID]bool{}, n: 1}
			fs := &evaltest.FakeSource{Fn: src.fn}
			n := e.startNode(t, pnodeOpts{name: "a", src: fs, evalClock: ev.Now, timing: Timing{GroupWait: ms2(200), GroupInterval: ms2(500),
				RepeatInterval: 2 * time.Second}})
			waitFor(t, 20*time.Second, "leading", n.leading)
			r := e.evalRule(t, "stale-repeat")
			uid := e.q("SELECT uid FROM alert_rules WHERE id = $1", r)
			src.set(r, true)
			e.rc.Wait(t, 1, 30*time.Second)
			next := func(what string) {
				t.Helper()
				last, err := time.Parse(time.RFC3339Nano, e.q(`SELECT to_char(last_eval_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
					FROM alert_rules WHERE id = $1`, r))
				if err != nil {
					t.Fatal(err)
				}
				tick := last.Add(30 * time.Second)
				ev.Set(tick.Add(100 * time.Millisecond))
				waitFor(t, 30*time.Second, what, func() bool {
					return e.q("SELECT (last_eval_at >= $2::timestamptz)::text FROM alert_rules WHERE id = $1", r, tick) == "true"
				})
			}
			svc := rules.New(e.db, nil)
			rc := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-pause", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
			res, err := svc.SetPaused(itestCtx(t), rc, uid, 1, core.PauseOn)
			if err != nil {
				t.Fatalf("pause: %v", err)
			}
			next("the paused tick")
			time.Sleep(3 * time.Second) // longer than the repeat interval
			src.set(r, false)
			if _, err := svc.SetPaused(itestCtx(t), rc, uid, res.Rule.ETag, core.PauseOff); err != nil {
				t.Fatalf("resume: %v", err)
			}
			time.Sleep(1500 * time.Millisecond) // deadlines fall due before the resumed evaluation
			n.waitPasses(t, 2)
			if got := e.rc.Count(); got != 1 {
				t.Fatalf("%d notifications before the resumed evaluation, want 1 (the first only)", got)
			}
			next("the resumed tick")
			ps := e.rc.Wait(t, 2, 15*time.Second)
			e.quiet(t, 2, 1500*time.Millisecond)
			bodies := posted(t, ps)
			if bodies[0]["notificationReason"] != "first" || bodies[1]["notificationReason"] != "all_resolved" {
				t.Fatalf("reasons %v, %v; want first then all_resolved", bodies[0]["notificationReason"], bodies[1]["notificationReason"])
			}
		})
	}
}

// pauseAt opens a pause span of r at at and sets its flag, as the pause route does.
func (e *henv) pauseAt(t *testing.T, r uuid.UUID, at time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", r)
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO rule_pause_spans (org_id, rule_id, span_id, paused_at)
		SELECT org_id, id, gen_random_uuid(), $2 FROM alert_rules WHERE id = $1`, r, at)
}

// resumeAt records the resume on r's open span and clears its flag, as the resume route does.
func (e *henv) resumeAt(t *testing.T, r uuid.UUID, at time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = false WHERE id = $1", r)
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE rule_pause_spans SET resumed_at = $2 WHERE rule_id = $1 AND resumed_at IS NULL", r, at)
}

// settleAt settles r's resumed spans at at, as the evaluator's settling tick does.
func (e *henv) settleAt(t *testing.T, r uuid.UUID, at time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE rule_pause_spans SET settled_at = $2 WHERE rule_id = $1 AND resumed_at IS NOT NULL AND settled_at IS NULL", r, at)
}

// TestResumeCatchUpNoStaleRepeat (#632 review r2 R1-5): the dispatcher stops before a repeat is due
// during the pause and restarts after the healthy resumed evaluation was folded; the deadlines it
// catches up from the pause up to the first resumed evaluation decide nothing, so the receiver gets
// the first and then only the resolution.
func TestResumeCatchUpNoStaleRepeat(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: 2 * time.Second})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second)
			// The dispatcher stops; the rule is paused, resumed, and its resumed tick resolves.
			e.pauseAt(t, r, t0.Add(ms2(500)))
			e.emit(t, e.org, r, 1, "paused", t0.Add(ms2(600)), time.Time{})
			e.resumeAt(t, r, t0.Add(5*time.Second))
			e.emit(t, e.org, r, 1, "normal", t0.Add(6*time.Second), time.Time{})
			e.settleAt(t, r, t0.Add(6*time.Second))
			// It restarts at +9 s: the overdue deadlines from +1.2 s are caught up.
			for range 4 {
				e.passAt(t, d, w, t0.Add(9*time.Second))
			}
			if got := reasons(e.nflog(t, e.org), false); got != "first,all_resolved" {
				t.Fatalf("nflog %s, want first,all_resolved (no stale repeat)", got)
			}
			e.rc.Wait(t, 2, 15*time.Second)
			e.quiet(t, 2, 500*time.Millisecond)
		})
	}
}

// TestResumeWithoutTickHeld (#632 review r2 N1): a pause and resume with no evaluation in between
// leaves no event out of Paused; deadlines between the resume and the first resumed evaluation still
// decide nothing (no repeat), and the first deadline after it decides as usual.
func TestResumeWithoutTickHeld(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: 2 * time.Second})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second)
			e.pauseAt(t, r, t0.Add(ms2(500)))
			e.resumeAt(t, r, t0.Add(ms2(800))) // no tick in between
			for s := 1; s <= 5; s++ {
				e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+ms2(200)))
			}
			if got := reasons(e.nflog(t, e.org), true); got != "first" {
				t.Fatalf("nflog before the first resumed evaluation: %s, want first only", got)
			}
			e.settleAt(t, r, t0.Add(ms2(5500))) // the first resumed tick, still firing: no event
			e.passAt(t, d, w, t0.Add(ms2(6200)))
			if got := reasons(e.nflog(t, e.org), true); got != "first,repeat" {
				t.Fatalf("nflog after the first resumed evaluation: %s, want first,repeat", got)
			}
		})
	}
}

// TestResumeDampedOfflineUntilConfirmation (#632 review r3 N1): a damped resume settles only when
// its confirmation commits (the outbox record paused → normal); the dispatcher is offline from
// before the repeat falls due until after the confirmation, and its catch-up sends only the
// resolution.
func TestResumeDampedOfflineUntilConfirmation(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Second})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second)
			// Offline from here. The pause, the resume, the damped resumed tick at +1.5 s (history
			// only: no event) and the confirmation at +7 s, which settles the span.
			e.pauseAt(t, r, t0.Add(ms2(500)))
			e.emit(t, e.org, r, 1, "paused", t0.Add(ms2(600)), time.Time{})
			e.resumeAt(t, r, t0.Add(ms2(1000)))
			e.emit(t, e.org, r, 1, "normal", t0.Add(7*time.Second), time.Time{})
			e.settleAt(t, r, t0.Add(7*time.Second))
			for range 4 {
				e.passAt(t, d, w, t0.Add(9*time.Second))
			}
			if got := reasons(e.nflog(t, e.org), false); got != "first,all_resolved" {
				t.Fatalf("nflog %s, want first,all_resolved", got)
			}
			e.rc.Wait(t, 2, 15*time.Second)
			e.quiet(t, 2, 500*time.Millisecond)
		})
	}
}

// TestFlappingPauseHistoryOnly (#632 review r3 N1): a flapping, damped instance whose only pause
// tick wrote history and no outbox record: the dispatcher never sees a pause event, yet its
// deadlines from the pause until the confirmation decide nothing; the receiver gets only the
// resolution after the first notification.
func TestFlappingPauseHistoryOnly(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Second})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second)
			e.pauseAt(t, r, t0.Add(ms2(500))) // the pause tick at +0.6 s writes history only
			for s := 1; s <= 3; s++ {
				e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+ms2(200)))
			}
			e.resumeAt(t, r, t0.Add(ms2(3500)))
			for s := 4; s <= 6; s++ { // resumed, still damped
				e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+ms2(200)))
			}
			e.emit(t, e.org, r, 1, "normal", t0.Add(7*time.Second), time.Time{})
			e.settleAt(t, r, t0.Add(7*time.Second))
			e.passAt(t, d, w, t0.Add(ms2(7200)))
			if got := reasons(e.nflog(t, e.org), false); got != "first,all_resolved" {
				t.Fatalf("nflog %s, want first,all_resolved", got)
			}
			e.rc.Wait(t, 2, 15*time.Second)
			e.quiet(t, 2, 500*time.Millisecond)
		})
	}
}

// TestTwoPausesOneOutage (#632 review r3 R3-1): two pause/resume cycles while the dispatcher is
// offline; its catch-up decides nothing at the deadlines inside either span (no repeat from either
// pause), a repeat between the spans is the rule's own, and the resolution follows the second.
func TestTwoPausesOneOutage(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Second})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second)
			// Offline. Span 1: [+0.5 s, settled +2.5 s), resumed into the same firing; span 2:
			// [+4 s, settled +7 s), resumed into normal.
			e.pauseAt(t, r, t0.Add(ms2(500)))
			e.emit(t, e.org, r, 1, "paused", t0.Add(ms2(600)), time.Time{})
			e.resumeAt(t, r, t0.Add(2*time.Second))
			e.emit(t, e.org, r, 1, "firing", t0.Add(ms2(2500)), time.Time{})
			e.settleAt(t, r, t0.Add(ms2(2500)))
			e.pauseAt(t, r, t0.Add(4*time.Second))
			e.emit(t, e.org, r, 1, "paused", t0.Add(ms2(4100)), time.Time{})
			e.resumeAt(t, r, t0.Add(6*time.Second))
			e.emit(t, e.org, r, 1, "normal", t0.Add(7*time.Second), time.Time{})
			e.settleAt(t, r, t0.Add(7*time.Second))
			for range 4 {
				e.passAt(t, d, w, t0.Add(9*time.Second))
			}
			rows := e.nflog(t, e.org)
			for _, x := range rows {
				ws := x.WindowStart
				in1 := !ws.Before(t0.Add(ms2(500))) && ws.Before(t0.Add(ms2(2500)))
				in2 := !ws.Before(t0.Add(4*time.Second)) && ws.Before(t0.Add(7*time.Second))
				if in1 || in2 {
					t.Errorf("row %s at %v is inside a pause span", x.Reason, ws.Sub(t0))
				}
			}
			if got := reasons(rows, false); got != "first,repeat,all_resolved" {
				t.Fatalf("nflog %s, want first, the repeat at +3.2 s between the spans, all_resolved\n%s", got, fmtRows(rows))
			}
		})
	}
}

// TestPausedOverdueDeadlineHeld (#632 review r4 R1-6): the dispatcher is down from before its
// pre-pause deadline; the rule is paused and the default receiver switched; a new dispatcher
// starting during the pause processes the overdue pre-pause deadline and decides nothing: the
// original lineage stays open and no job is created.
func TestPausedOverdueDeadlineHeld(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			a := e.cp(t, e.org, "cp-a", true)
			b := e.cp(t, e.org, "cp-b", false)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Second})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			jobs := len(e.jobs(t, e.org))
			// Down; the next deadline (+1.2 s) is overdue. The pause at +3 s, then the switch.
			e.pauseAt(t, r, t0.Add(3*time.Second))
			e.setDefault(t, e.org, a, false)
			e.setDefault(t, e.org, b, true)
			d2, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Second})
			for range 3 {
				e.passAt(t, d2, w, t0.Add(5*time.Second))
			}
			rows := e.nflog(t, e.org)
			if len(rows) != 1 || rows[0].Reason != "first" || rows[0].Closed != nil || rows[0].Receiver != a.String() {
				t.Fatalf("nflog %s, want the one open first to cp-a", fmtRows(rows))
			}
			if got := len(e.jobs(t, e.org)); got != jobs {
				t.Fatalf("%d jobs, want %d (none new)", got, jobs)
			}
		})
	}
}

// TestDeletePausedRuleNoStaleRepeat (#632 review r4 R4-1): the dispatcher is down from the pause
// through the rule's deletion; the delete ends the span at deleted_at, so the overdue repeat
// deadlines before it stay held and the first deadline after it resolves the alert at deleted_at:
// the receiver gets the original firing and one resolution.
func TestDeletePausedRuleNoStaleRepeat(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			uid := e.q("SELECT uid FROM alert_rules WHERE id = $1", r)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Second})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second)
			e.pauseAt(t, r, t0.Add(ms2(500)))
			e.emit(t, e.org, r, 1, "paused", t0.Add(ms2(600)), time.Time{})
			time.Sleep(time.Until(t0.Add(4 * time.Second))) // repeats fall due at +1.2, +2.2, +3.2 s
			rc := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-delete", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
			if err := rules.New(e.db, nil).DeleteRule(itestCtx(t), rc, uid, 1); err != nil {
				t.Fatalf("delete: %v", err)
			}
			deleted, err := time.Parse(time.RFC3339Nano, e.q(`SELECT to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') FROM alert_rules WHERE id = $1`, r))
			if err != nil {
				t.Fatal(err)
			}
			if got := e.q(`SELECT (resumed_at = $2::timestamptz AND settled_at = $2::timestamptz)::text FROM rule_pause_spans WHERE rule_id = $1`, r, deleted); got != "true" {
				t.Fatalf("the span is not ended at deleted_at: %s", got)
			}
			for range 4 {
				e.passAt(t, d, w, t0.Add(8*time.Second))
			}
			if got := reasons(e.nflog(t, e.org), false); got != "first,all_resolved" {
				t.Fatalf("nflog %s, want first,all_resolved", got)
			}
			ps := e.rc.Wait(t, 2, 15*time.Second)
			e.quiet(t, 2, 500*time.Millisecond)
			last := posted(t, ps[1:])[0]
			if a := alertsOf(last); last["notificationReason"] != "all_resolved" || len(a) != 1 || a[0]["endsAt"] != rfc(deleted) {
				t.Fatalf("resolution %v %v, want all_resolved ending at %s", last["notificationReason"], a, rfc(deleted))
			}
		})
	}
}

// TestPruneKeepsSpanForUnconsumedEvent (#632 review r4 R4-2): a settled pause span, no group yet,
// and an old unconsumed firing event visible before the span settled: the retention run keeps the
// span (folding the event creates a group whose first deadline falls inside it), and the catch-up
// sends nothing inside the span.
func TestPruneKeepsSpanForUnconsumedEvent(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			base := e.clock.Now().Add(-30 * time.Second)
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO dispatch_state (org_id, enabled_at) VALUES ($1, $2)", uuid.UUID(e.org), base.Add(-time.Hour))
			e.emit(t, e.org, r, 1, "firing", base, time.Time{})
			e.pauseAt(t, r, base.Add(ms2(100)))
			e.resumeAt(t, r, base.Add(4*time.Second))
			e.settleAt(t, r, base.Add(5*time.Second))
			var pruned int64
			if err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				pruned, err = tx.PrunePauseSpans(ctx, time.Second)
				return err
			}); err != nil {
				t.Fatal(err)
			}
			if pruned != 0 || e.n(t, "SELECT count(*) FROM rule_pause_spans WHERE rule_id = $1", r) != 1 {
				t.Fatalf("pruned %d, want the span kept", pruned)
			}
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: 2 * time.Second, RepeatInterval: time.Hour})
			w := e.leader(t)
			for range 4 {
				e.passAt(t, d, w, e.clock.Now())
			}
			rows := e.nflog(t, e.org)
			if len(rows) == 0 {
				t.Fatal("nothing sent after the span")
			}
			for _, x := range rows {
				if !x.WindowStart.Before(base.Add(ms2(100))) && x.WindowStart.Before(base.Add(5*time.Second)) {
					t.Errorf("row %s at %v is inside the span", x.Reason, x.WindowStart.Sub(base))
				}
			}
			if rows[0].Reason != "first" || rows[0].WindowStart.Before(base.Add(5*time.Second)) {
				t.Errorf("first row %s at %v, want first after the span settled", rows[0].Reason, rows[0].WindowStart.Sub(base))
			}
		})
	}
}

// TestPauseBetweenHoldAndSnapshot (#632 review r5 R5-1): a pause and a default receiver switch
// commit between the flush's span read and its route snapshot; the snapshot's pause flag holds the
// deadline, so the original lineage stays open and the new receiver gets no job.
func TestPauseBetweenHoldAndSnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			a := e.cp(t, e.org, "cp-a", true)
			b := e.cp(t, e.org, "cp-b", false)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Second})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			var once sync.Once
			d.hooks.at = func(_ context.Context, p hookPoint, _ string) error {
				if p == hookFlushBeforeSnapshot {
					once.Do(func() {
						e.pauseAt(t, r, t0.Add(time.Second))
						e.setDefault(t, e.org, a, false)
						e.setDefault(t, e.org, b, true)
					})
				}
				return nil
			}
			e.passAt(t, d, w, t0.Add(ms2(1200)))
			rows := e.nflog(t, e.org)
			if len(rows) != 1 || rows[0].Reason != "first" || rows[0].Closed != nil || rows[0].Receiver != a.String() {
				t.Fatalf("nflog %s, want the one open first to cp-a", fmtRows(rows))
			}
			if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE contact_point_id = $1", b); n != 0 {
				t.Fatalf("%d jobs for cp-b, want 0", n)
			}
		})
	}
}

// deleteForRestore deletes the rule through the rule service and returns restore, which brings it
// back through an import of its head (#682): a dry run, then the commit; the restored rule is
// paused with an open span.
func (e *henv) deleteForRestore(t *testing.T, r uuid.UUID) (restore func()) {
	t.Helper()
	uid := e.q("SELECT uid FROM alert_rules WHERE id = $1", r)
	spec := e.q(`SELECT v.spec::text FROM alert_rules a JOIN alert_rule_versions v ON v.rule_id = a.id AND v.version = a.head_version WHERE a.id = $1`, r)
	body, err := ruleyaml.Document(ruleyaml.Doc{UID: uid, Folder: "root", Spec: []byte(spec)})
	if err != nil {
		t.Fatal(err)
	}
	rc := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-restore", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
	svc := rules.New(e.db, nil)
	etag, err := strconv.ParseInt(e.q("SELECT etag::text FROM alert_rules WHERE id = $1", r), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.DeleteRule(itestCtx(t), rc, uid, etag); err != nil {
		t.Fatalf("delete: %v", err)
	}
	return func() {
		t.Helper()
		dry, err := svc.ImportRules(itestCtx(t), rc, body, core.RuleImportRequest{DryRun: true})
		if err != nil || len(dry.Items) != 1 || dry.Items[0].Action != core.ImportRestore {
			t.Fatalf("dry run: %+v %v", dry, err)
		}
		if _, err := svc.ImportRules(itestCtx(t), rc, body, core.RuleImportRequest{Digest: dry.Digest}); err != nil {
			t.Fatalf("restore: %v", err)
		}
	}
}

// TestRestoredRuleHeldAsPaused (#682 §4.4): a rule restored before the dispatcher saw its
// deletion is held as paused (no resolution, no repeat); one restored after closeDeleted resolved
// its alert at deleted_at sends nothing more.
func TestRestoredRuleHeldAsPaused(t *testing.T) {
	for _, when := range []string{"before", "after"} {
		for _, c := range storetest.Clusters(t) {
			t.Run(when+"/"+c.Name, func(t *testing.T) {
				e := newEnv(t, c)
				e.cp(t, e.org, "cp-a", true)
				r := e.evalRule(t, "restored")
				d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Second})
				w := e.leader(t)
				t0 := e.clock.Now()
				e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
				e.passAt(t, d, w, t0.Add(ms2(200)))
				e.rc.Wait(t, 1, 15*time.Second)
				restore := e.deleteForRestore(t, r)
				if when == "before" {
					restore()
					for s := 1; s <= 4; s++ {
						e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+ms2(200)))
					}
					if got := reasons(e.nflog(t, e.org), false); got != "first" {
						t.Fatalf("nflog %s, want first only (held as paused)", got)
					}
					e.quiet(t, 1, 500*time.Millisecond)
					return
				}
				for s := 1; s <= 2; s++ {
					e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+ms2(200)))
				}
				if got := reasons(e.nflog(t, e.org), false); got != "first,all_resolved" {
					t.Fatalf("nflog after the delete %s, want first,all_resolved", got)
				}
				e.rc.Wait(t, 2, 15*time.Second)
				restore()
				for s := 3; s <= 6; s++ {
					e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+ms2(200)))
				}
				if got := reasons(e.nflog(t, e.org), false); got != "first,all_resolved" {
					t.Fatalf("nflog after the restore %s, want first,all_resolved", got)
				}
				e.quiet(t, 2, 500*time.Millisecond)
			})
		}
	}
}
