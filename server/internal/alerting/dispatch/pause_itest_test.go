//go:build itest

package dispatch

import (
	"maps"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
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
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", r)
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
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = false WHERE id = $1", r)
			e.emit(t, e.org, r, 1, "firing", t0.Add(ms2(7000)), time.Time{})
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
			if got := e.q(`SELECT (resume_eval_at = last_eval_at AND resume_eval_at > resumed_at AND paused_at < resumed_at)::text
				FROM alert_rules WHERE id = $1`, r); got != "true" {
				t.Fatalf("resume_eval_at is not the first resumed tick: %s", e.q(`SELECT paused_at::text || ' ' || resumed_at::text || ' ' ||
					coalesce(resume_eval_at::text, 'NULL') || ' ' || last_eval_at::text FROM alert_rules WHERE id = $1`, r))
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
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", r)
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
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = false WHERE id = $1", r)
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

// setPauseTimes writes the rule's pause columns as the routes and the evaluator would (zero: NULL).
func (e *henv) setPauseTimes(t *testing.T, r uuid.UUID, paused bool, pausedAt, resumedAt, resumeEval time.Time) {
	t.Helper()
	ts := func(v time.Time) any {
		if v.IsZero() {
			return nil
		}
		return v
	}
	storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_rules SET paused = $2, paused_at = $3::timestamptz, resumed_at = $4::timestamptz,
		resume_eval_at = $5::timestamptz WHERE id = $1`, r, paused, ts(pausedAt), ts(resumedAt), ts(resumeEval))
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
			e.setPauseTimes(t, r, true, t0.Add(ms2(500)), time.Time{}, time.Time{})
			e.emit(t, e.org, r, 1, "paused", t0.Add(ms2(600)), time.Time{})
			e.setPauseTimes(t, r, false, t0.Add(ms2(500)), t0.Add(5*time.Second), time.Time{})
			e.emit(t, e.org, r, 1, "normal", t0.Add(6*time.Second), time.Time{})
			e.setPauseTimes(t, r, false, t0.Add(ms2(500)), t0.Add(5*time.Second), t0.Add(6*time.Second))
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
			e.setPauseTimes(t, r, false, t0.Add(ms2(500)), t0.Add(ms2(800)), time.Time{}) // no tick in between
			for s := 1; s <= 5; s++ {
				e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+ms2(200)))
			}
			if got := reasons(e.nflog(t, e.org), true); got != "first" {
				t.Fatalf("nflog before the first resumed evaluation: %s, want first only", got)
			}
			e.setPauseTimes(t, r, false, t0.Add(ms2(500)), t0.Add(ms2(800)), t0.Add(ms2(5500))) // still firing: no event
			e.passAt(t, d, w, t0.Add(ms2(6200)))
			if got := reasons(e.nflog(t, e.org), true); got != "first,repeat" {
				t.Fatalf("nflog after the first resumed evaluation: %s, want first,repeat", got)
			}
		})
	}
}

// TestResumeDampedHeld (#632 review r2 N1): a damped resume leaves Paused with a history record
// only, so no event out of Paused reaches the dispatcher; while the instance's last notified state
// is still Paused the group decides nothing (no stale repeat), and the damped outbox record that
// follows (paused → normal) is sent as the resolution.
func TestResumeDampedHeld(t *testing.T) {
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
			e.setPauseTimes(t, r, true, t0.Add(ms2(500)), time.Time{}, time.Time{})
			e.emit(t, e.org, r, 1, "paused", t0.Add(ms2(600)), time.Time{})
			// The resumed tick at +1.5 s: Normal, damped (history only), last notified Paused.
			e.setPauseTimes(t, r, false, t0.Add(ms2(500)), t0.Add(ms2(1000)), t0.Add(ms2(1500)))
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state,
				state_since, fencing, eval_state, history_since) VALUES ($1, $2, $3, '{}', '{}', 'normal', now(), 1,
				'{"state":"normal","notified":"paused"}', now())`, uuid.UUID(e.org), r, lhBytes(1))
			for s := 2; s <= 6; s++ {
				e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+ms2(200)))
			}
			if got := reasons(e.nflog(t, e.org), true); got != "first" {
				t.Fatalf("nflog while the damped resume is unconfirmed: %s, want first only", got)
			}
			// The agreeing tick at +7 s emits the net outbox record.
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_instances SET eval_state = '{"state":"normal","notified":"normal"}' WHERE rule_id = $1`, r)
			e.emit(t, e.org, r, 1, "normal", t0.Add(7*time.Second), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(7200)))
			if got := reasons(e.nflog(t, e.org), false); got != "first,all_resolved" {
				t.Fatalf("nflog %s, want first,all_resolved", got)
			}
		})
	}
}
