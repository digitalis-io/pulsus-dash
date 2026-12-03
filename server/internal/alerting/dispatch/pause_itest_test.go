//go:build itest

package dispatch

import (
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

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
			// The evaluator's clock is held and moved one tick at a time; it starts 5 minutes back,
			// so every tick it runs is in the past of the dispatcher's wall clock.
			ev := &clock{}
			ev.Set(time.Now().UTC().Add(-5 * time.Minute))
			e.clock.Real()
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
