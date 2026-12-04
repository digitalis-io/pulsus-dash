//go:build itest

package dispatch

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The routed pause itests (#575 §4.3 steps 2, 3 and 8, #616): holds per rule in shared groups.

// TestRoutedPauseCatchUp (R1-7): a deadline inside A's pause span decides nothing, after a
// takeover too (catch-up included); A's resolution committed during a flush is folded by the next
// deadline's cutoff and sent exactly once.
func TestRoutedPauseCatchUp(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[]}`)
			x := map[string]string{"team": "x"}
			e.emitL(t, e.org, a, 1, "firing", t0, x)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			e.pauseAt(t, a, f.Add(time.Minute))
			e.emitL(t, e.org, a, 1, "paused", f.Add(time.Minute), x)
			e.resumeAt(t, a, f.Add(7*time.Minute))
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, f.Add(12*time.Minute)) // W* = F + 10 m, inside the unsettled span
			if got := reasons(e.nflog(t, e.org), true); got != "first" {
				t.Fatalf("nflog %s inside the span", got)
			}
			e.emitL(t, e.org, a, 1, "firing", f.Add(13*time.Minute), x)
			e.settleAt(t, a, f.Add(13*time.Minute))
			once := false
			d2.withHook(func(_ context.Context, p hookPoint, _ string) error {
				if p == hookFlushBeforeSnapshot && !once {
					once = true
					e.emitL(t, e.org, a, 1, "resolved", f.Add(14*time.Minute), x) // commits during the flush
				}
				return nil
			})
			e.passAt(t, d2, w2, f.Add(15*time.Minute))
			e.passAt(t, d2, w2, f.Add(20*time.Minute))
			if got := reasons(e.nflog(t, e.org), false); got != "first,all_resolved" {
				t.Fatalf("nflog %s, want first,all_resolved", got)
			}
			if n := e.n(t, "SELECT count(*) FROM nflog n, jsonb_array_elements(n.resolved) m WHERE n.org_id = $1", e.org); n != 1 {
				t.Errorf("%d resolutions, want 1", n)
			}
		})
	}
}

// TestRoutedHeldPartialResolve (R1-8): with A paused, B's resolution is some_resolved with A kept
// firing (H); A survives the prune, its resume in the same state sends nothing, and its later
// resolution is sent once.
func TestRoutedHeldPartialResolve(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[]}`)
			x := map[string]string{"team": "x"}
			e.emitL(t, e.org, a, 1, "firing", t0, x)
			e.emitL(t, e.org, b, 1, "firing", t0, x)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			e.pauseAt(t, a, f.Add(time.Minute))
			e.emitL(t, e.org, a, 1, "paused", f.Add(time.Minute), x)
			e.emitL(t, e.org, b, 1, "resolved", f.Add(2*time.Minute), x)
			e.passAt(t, d, w, f.Add(5*time.Minute))
			js := e.sent(t, e.org)
			if len(js) != 2 || js[1].N.Reason != "some_resolved" || js[1].N.Status != "firing" || strings.Join(js[1].N.Firing, ",") != fp(a, 1) ||
				strings.Join(js[1].N.Resolved, ",") != fp(b, 1) {
				t.Fatalf("jobs %s", summary(js))
			}
			if _, err := d.Prune(itestCtx(t), f.Add(6*time.Minute)); err != nil {
				t.Fatal(err)
			}
			if n := e.n(t, "SELECT count(*) FROM notify_alerts WHERE org_id = $1 AND rule_id = $2", e.org, a); n != 1 {
				t.Fatalf("A's episode did not survive the prune (%d)", n)
			}
			e.resumeAt(t, a, f.Add(7*time.Minute))
			e.emitL(t, e.org, a, 1, "firing", f.Add(7*time.Minute), x)
			e.settleAt(t, a, f.Add(7*time.Minute))
			e.passAt(t, d, w, f.Add(10*time.Minute))
			if n := len(e.sent(t, e.org)); n != 2 {
				t.Fatalf("%d jobs after the resume, want none new", n-2)
			}
			e.emitL(t, e.org, a, 1, "resolved", f.Add(11*time.Minute), x)
			e.passAt(t, d, w, f.Add(15*time.Minute))
			js = e.sent(t, e.org)
			if len(js) != 3 || js[2].N.Reason != "all_resolved" || strings.Join(js[2].N.Resolved, ",") != fp(a, 1) {
				t.Fatalf("jobs %s", summary(js))
			}
		})
	}
}

// TestHeldWithdrawn (N7): a paused A moved away from R1 by a switch is withdrawn there: R1's next
// payload and firing set exclude it.
func TestHeldWithdrawn(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-r1", false)
			e.cp(t, e.org, "cp-r2", false)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-r1","groupBy":["team"],"routes":[]}`)
			x := map[string]string{"team": "x"}
			e.emitL(t, e.org, a, 1, "firing", t0, x)
			e.emitL(t, e.org, b, 1, "firing", t0, x)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			e.pauseAt(t, a, f.Add(time.Minute))
			e.emitL(t, e.org, a, 1, "paused", f.Add(time.Minute), x)
			e.clock.Set(f.Add(2 * time.Minute))
			e.route(t, d, w, e.org, `{"receiver":"cp-r1","groupBy":["team"],"routes":[
				{"name":"a","matchers":[{"name":"alertname","op":"=","value":"A"}],"receiver":"cp-r2"}]}`)
			e.emitL(t, e.org, b, 2, "firing", f.Add(3*time.Minute), x)
			e.passAt(t, d, w, f.Add(5*time.Minute))
			r1 := to(e.sent(t, e.org), "cp-r1")
			if len(r1) != 2 || r1[1].N.Reason != "new_alerts" || strings.Join(r1[1].N.Firing, ",") != strings.Join(sorted(fp(b, 1), fp(b, 2)), ",") {
				t.Fatalf("R1 %s, want new_alerts without A", summary(r1))
			}
			if n := e.n(t, `SELECT count(*) FROM nflog n, jsonb_array_elements(n.firing) m WHERE n.org_id = $1 AND n.reason = 'new_alerts'
				AND m->>'k' = $2`, e.org, keyHex(a, 1)); n != 0 {
				t.Errorf("A is in R1's firing set")
			}
		})
	}
}

// TestHeldDisabledNotListed (R5-2): a held rule switched to notify:false is not kept firing (not in
// H): B's resolution is sent without A; A re-enabled and resumed while firing gets a fresh first.
func TestHeldDisabledNotListed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[]}`)
			x := map[string]string{"team": "x"}
			e.emitL(t, e.org, a, 1, "firing", t0, x)
			e.emitL(t, e.org, b, 1, "firing", t0, x)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			e.pauseAt(t, a, f.Add(time.Minute))
			e.emitL(t, e.org, a, 1, "paused", f.Add(time.Minute), x)
			e.oldRuleVersion(t, e.org, a, map[string]any{"notify": false})
			e.emitL(t, e.org, b, 1, "resolved", f.Add(2*time.Minute), x)
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, f.Add(5*time.Minute))
			js := e.sent(t, e.org)
			if len(js) != 2 || strings.Join(js[1].N.Resolved, ",") != fp(b, 1) || len(js[1].N.Firing) != 0 || js[1].N.Labels[fp(a, 1)] != nil {
				t.Fatalf("jobs %s, want B resolved without A", summary(js))
			}
			e.oldRuleVersion(t, e.org, a, map[string]any{"notify": true})
			e.resumeAt(t, a, f.Add(6*time.Minute))
			e.emitL(t, e.org, a, 1, "firing", f.Add(6*time.Minute), x)
			e.settleAt(t, a, f.Add(6*time.Minute))
			e.passAt(t, d2, w2, f.Add(10*time.Minute))
			js = e.sent(t, e.org)
			if len(js) != 3 || js[2].N.Reason != "first" || strings.Join(js[2].N.Firing, ",") != fp(a, 1) {
				t.Fatalf("jobs %s, want A's fresh first", summary(js))
			}
		})
	}
}

// TestHeldResolutionDelivered (review r5 #17): with A paused (held, kept firing) and B resolved in
// one routed group, the some_resolved job lists A as firing and B as resolved, as decided, and the
// worker delivers it to the receiver exactly once while A stays paused: only B's rule (eligible at
// the decision) is pause-checked.
func TestHeldResolutionDelivered(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[]}`)
			x := map[string]string{"team": "x"}
			e.emitL(t, e.org, a, 1, "firing", t0, x)
			e.emitL(t, e.org, b, 1, "firing", t0, x)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			e.rc.Wait(t, 1, 15*time.Second)
			f := t0.Add(10 * time.Second)
			e.pauseAt(t, a, f.Add(time.Minute))
			e.emitL(t, e.org, a, 1, "paused", f.Add(time.Minute), x)
			e.emitL(t, e.org, b, 1, "resolved", f.Add(2*time.Minute), x)
			e.passAt(t, d, w, f.Add(5*time.Minute))
			js := e.sent(t, e.org)
			if len(js) != 2 || js[1].N.Reason != "some_resolved" || strings.Join(js[1].N.Firing, ",") != fp(a, 1) ||
				strings.Join(js[1].N.Resolved, ",") != fp(b, 1) {
				t.Fatalf("jobs %s", summary(js))
			}
			// A, held, is carried with its rule in heldRuleId and an empty ruleId; only B is checked.
			held := e.q(`SELECT (payload->'pauseCheckRules')::text || ' ' || (SELECT string_agg(coalesce(al->>'heldRuleId', '-') || '/' || (al->>'ruleId'), ',')
				FROM jsonb_array_elements(payload->'alerts') al) FROM delivery_jobs WHERE org_id = $1 AND payload->>'reason' = 'some_resolved'`, e.org)
			if want := `["` + b.String() + `"] ` + a.String() + `/00000000-0000-0000-0000-000000000000,-/` + b.String(); held != want {
				t.Errorf("the job's pause checks and rule ids: %s, want %s", held, want)
			}
			ps := e.rc.Wait(t, 2, 15*time.Second)
			e.quiet(t, 2, time.Second)
			body := posted(t, ps[1:])[0]
			if body["notificationReason"] != "some_resolved" {
				t.Errorf("the receiver got %v, want B's some_resolved", body["notificationReason"])
			}
			var firing, resolved int
			for _, al := range alertsOf(body) {
				switch al["status"] {
				case "firing":
					firing++
				case "resolved":
					resolved++
				}
			}
			if firing != 1 || resolved != 1 {
				t.Errorf("the delivered body has %d firing and %d resolved alerts, want A firing and B resolved", firing, resolved)
			}
			if e.q("SELECT paused::text FROM alert_rules WHERE id = $1", a) != "true" {
				t.Error("A is no longer paused")
			}
		})
	}
}

// TestNoSendResolvedPausedRule (review r6 #20): with sendResolved off, B resolves while A joins; the
// new_alerts job carries A only, and pauseCheckRules lists A only, so B paused between the decision
// and the send does not hold it: the receiver gets A's new_alerts exactly once.
func TestNoSendResolvedPausedRule(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true, func(cp *notifytest.ContactPoint) { cp.NoSendResolved = true })
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[]}`)
			x := map[string]string{"team": "x"}
			e.emitL(t, e.org, b, 1, "firing", t0, x)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			e.rc.Wait(t, 1, 15*time.Second)
			f := t0.Add(10 * time.Second)
			e.emitL(t, e.org, b, 1, "resolved", f.Add(time.Minute), x)
			e.emitL(t, e.org, a, 1, "firing", f.Add(time.Minute), x)
			paused := false
			d.withHook(func(_ context.Context, p hookPoint, reason string) error {
				if p == hookFlushAfterNflog && reason == "new_alerts" && !paused {
					paused = true
					e.pauseAt(t, b, f.Add(5*time.Minute)) // B pauses before the worker sends
				}
				return nil
			})
			e.passAt(t, d, w, f.Add(5*time.Minute))
			if !paused {
				t.Fatal("no new_alerts decision")
			}
			ps := e.rc.Wait(t, 2, 15*time.Second)
			e.quiet(t, 2, time.Second)
			body := posted(t, ps[1:])[0]
			as := alertsOf(body)
			if body["notificationReason"] != "new_alerts" || len(as) != 1 || label(as[0], "alertname") != "A" {
				t.Errorf("delivered %v with %d alerts, want A's new_alerts only", body["notificationReason"], len(as))
			}
		})
	}
}
