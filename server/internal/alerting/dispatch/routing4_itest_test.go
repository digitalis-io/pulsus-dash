//go:build itest

package dispatch

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestRoutedNotifyOffOn (R1-5, R3-2, T16-029): in a shared group, a rule's notify switched off and
// on is a fresh first for that rule only, on the same lineage: (a) with another member resolving
// before the next deadline and a takeover in between, one row: first, A firing, B resolved with
// its original fingerprint and end, no reset; (b) a legacy group whose rule was switched off and
// on before the switch re-lists A as first; (c) a rule switched off only is never in a payload.
func TestRoutedNotifyOffOn(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			// (a)
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[]}`)
			e.emitL(t, e.org, a, 1, "firing", t0, map[string]string{"team": "x"})
			e.emitL(t, e.org, b, 1, "firing", t0, map[string]string{"team": "x"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			e.oldRuleVersion(t, e.org, a, map[string]any{"notify": false})
			e.oldRuleVersion(t, e.org, a, map[string]any{"notify": true})
			e.emitL(t, e.org, b, 1, "resolved", f.Add(time.Minute), map[string]string{"team": "x"})
			e.passAt(t, d, w, f.Add(time.Minute))
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, f.Add(5*time.Minute))
			js := e.sent(t, e.org)
			if len(js) != 2 || js[1].N.Reason != "first" || strings.Join(js[1].N.Firing, ",") != fp(a, 1) ||
				strings.Join(js[1].N.Resolved, ",") != fp(b, 1) || !js[1].N.EndsAt[fp(b, 1)].Equal(f.Add(time.Minute)) {
				t.Fatalf("(a) jobs %s", summary(js))
			}
			if got := reasons(e.nflog(t, e.org), true); got != "first,first" {
				t.Errorf("(a) nflog %s, want first,first on one lineage", got)
			}
			if n := e.n(t, "SELECT count(DISTINCT lineage_id) FROM nflog WHERE org_id = $1", e.org); n != 1 {
				t.Errorf("(a) %d lineages, want 1", n)
			}

			// (b) A legacy group.
			e = newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a = e.ruleT(t, e.org, "a", "A")
			d, _ = e.dispatcher(t, tt)
			w = e.leader(t)
			t0 = e.clock.Now()
			e.emit(t, e.org, a, 1, "firing", t0, time.Time{})
			e.passTimes(t, d, w, t0, 0, 200*time.Millisecond)
			e.oldRuleVersion(t, e.org, a, map[string]any{"notify": false})
			e.oldRuleVersion(t, e.org, a, map[string]any{"notify": true})
			e.clock.Set(t0.Add(time.Second))
			e.route(t, d, w, e.org, `{"groupBy":["alertname"],"routes":[]}`)
			e.passAt(t, d, w, t0.Add(2*time.Second))
			js = e.sent(t, e.org)
			if len(js) != 2 || js[1].N.Reason != "first" || strings.Join(js[1].N.Firing, ",") != legacyFP(1) || js[1].N.GroupKey != GroupKey(a) {
				t.Fatalf("(b) jobs %s", summary(js))
			}
			if got := reasons(e.nflog(t, e.org), true); got != "first,first" {
				t.Errorf("(b) nflog %s, want no reset", got)
			}

			// (c) A switched off only.
			e = newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a, b = e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ = e.dispatcher(t, tt)
			w = e.leader(t)
			t0 = e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[]}`)
			e.emitL(t, e.org, a, 1, "firing", t0, map[string]string{"team": "x"})
			e.emitL(t, e.org, b, 1, "firing", t0, map[string]string{"team": "x"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			e.oldRuleVersion(t, e.org, a, map[string]any{"notify": false})
			e.emitL(t, e.org, b, 2, "firing", t0.Add(time.Minute), map[string]string{"team": "x"})
			e.emitL(t, e.org, a, 2, "firing", t0.Add(time.Minute), map[string]string{"team": "x"})
			e.passTimes(t, d, w, t0, time.Minute, 5*time.Minute+10*time.Second)
			js = e.sent(t, e.org)
			if len(js) != 2 || js[1].N.Reason != "new_alerts" || strings.Join(js[1].N.Firing, ",") != strings.Join(sorted(fp(b, 1), fp(b, 2)), ",") ||
				len(js[1].N.Resolved) != 0 {
				t.Fatalf("(c) jobs %s, want B's alerts only", summary(js))
			}
		})
	}
}

func sorted(s ...string) []string {
	out := append([]string(nil), s...)
	for i := range out {
		for j := i + 1; j < len(out); j++ {
			if out[j] < out[i] {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out
}

// deleteRule soft-deletes the rule at at, as the rules service does.
func (e *henv) deleteRule(t *testing.T, rule uuid.UUID, at time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", rule, at)
}

// TestRoutedRuleDeleted (R1-6): a deleted rule's open copies end at its deletion and stay
// eligible: (a) its group's only rule deleted is all_resolved; (b) one of two is some_resolved
// with its fingerprint and endsAt = deleted_at.
func TestRoutedRuleDeleted(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, two := range []bool{false, true} {
				e := newEnv(t, c)
				e.cp(t, e.org, "cp-a", true)
				a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				t0 := e.clock.Now()
				e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[]}`)
				e.emitL(t, e.org, a, 1, "firing", t0, map[string]string{"team": "x"})
				if two {
					e.emitL(t, e.org, b, 1, "firing", t0, map[string]string{"team": "x"})
				}
				e.passTimes(t, d, w, t0, 0, 10*time.Second)
				del := t0.Add(time.Minute)
				e.deleteRule(t, a, del)
				e.passAt(t, d, w, t0.Add(5*time.Minute+10*time.Second))
				js := e.sent(t, e.org)
				if len(js) != 2 {
					t.Fatalf("two=%v: jobs %s", two, summary(js))
				}
				want := "all_resolved"
				if two {
					want = "some_resolved"
				}
				if js[1].N.Reason != want || strings.Join(js[1].N.Resolved, ",") != fp(a, 1) || !js[1].N.EndsAt[fp(a, 1)].Equal(del) {
					t.Errorf("two=%v: %s %+v, want %s with endsAt %v", two, summary(js[1:]), js[1].N.EndsAt, want, del)
				}
			}
		})
	}
}

// TestDeletedBeforeSwitch (R3-3): a rule deleted before B whose next deadline falls after it keeps
// its placement: the switch ends its open copies at deleted_at, R1 gets one resolved with that end
// and R2 nothing.
func TestDeletedBeforeSwitch(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-r1", false)
			e.cp(t, e.org, "cp-r2", false)
			a := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-r1","routes":[]}`)
			e.emitL(t, e.org, a, 1, "firing", t0, map[string]string{})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			del := f.Add(time.Minute)
			e.deleteRule(t, a, del)
			e.put(t, e.org, `{"receiver":"cp-r2","routes":[]}`)
			e.passAt(t, d, w, f.Add(2*time.Minute))
			if e.routedVersion(e.org) != 2 {
				t.Fatal("not switched")
			}
			e.passTimes(t, d, w, f, 5*time.Minute, 10*time.Minute)
			js := e.sent(t, e.org)
			r1, r2 := to(js, "cp-r1"), to(js, "cp-r2")
			if len(r1) != 2 || r1[1].N.Reason != "all_resolved" || !r1[1].N.EndsAt[fp(a, 1)].Equal(del) || len(r2) != 0 {
				t.Errorf("R1 %s %+v, R2 %s", summary(r1), r1, summary(r2))
			}
		})
	}
}

// TestStaleIdentityReleasesGroup (review r2 #9): a member whose rule was switched to notify:false
// before it resolved does not keep its group: after a switch away from its explicit receiver the
// group closes with no resolution job, and the contact point can be deleted.
func TestStaleIdentityReleasesGroup(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			x := e.cp(t, e.org, "cp-x", false)
			e.cp(t, e.org, "cp-d", true)
			a := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-x","routes":[]}`)
			e.emitL(t, e.org, a, 1, "firing", t0, map[string]string{})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			e.oldRuleVersion(t, e.org, a, map[string]any{"notify": false})
			e.emitL(t, e.org, a, 1, "resolved", f.Add(time.Minute), map[string]string{})
			e.clock.Set(f.Add(2 * time.Minute))
			e.route(t, d, w, e.org, `{"routes":[]}`)
			e.passTimes(t, d, w, f, 5*time.Minute, 10*time.Minute)
			if got := summary(to(e.sent(t, e.org), "cp-x")); got != "first@cp-x["+fp(a, 1)+"|]" {
				t.Errorf("cp-x got %s, want only the first (no resolution)", got)
			}
			if n := e.n(t, "SELECT count(*) FROM notify_groups WHERE org_id = $1", e.org); n != 0 {
				t.Errorf("%d groups left, want the stale group closed", n)
			}
			e.oldCP(t, e.org, oldSoftDeleteContactPoint, uuid.UUID(e.org), x)
		})
	}
}

// TestWithdrawnPausedReleasesGroup (review r3 #13): a group whose sole sent alert is paused and
// then switched away has no copies left: it is not held by the paused rule named in its latest
// row; its lineage closes with no resolution job and its receiver can be deleted while the rule is
// still paused.
func TestWithdrawnPausedReleasesGroup(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			x := e.cp(t, e.org, "cp-x", false)
			e.cp(t, e.org, "cp-d", true)
			a := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-x","routes":[]}`)
			e.emitL(t, e.org, a, 1, "firing", t0, map[string]string{})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			e.pauseAt(t, a, f.Add(time.Minute))
			e.emitL(t, e.org, a, 1, "paused", f.Add(time.Minute), map[string]string{})
			e.clock.Set(f.Add(2 * time.Minute))
			e.route(t, d, w, e.org, `{"routes":[]}`)
			e.passTimes(t, d, w, f, 5*time.Minute, 10*time.Minute)
			if got := summary(to(e.sent(t, e.org), "cp-x")); got != "first@cp-x["+fp(a, 1)+"|]" {
				t.Errorf("cp-x got %s, want only the first (no resolution)", got)
			}
			if n := e.n(t, "SELECT count(*) FROM notify_groups WHERE org_id = $1 AND receiver_ref = 'cp-x'", e.org); n != 0 {
				t.Errorf("%d cp-x groups left, want the withdrawn group closed", n)
			}
			if n := e.n(t, `SELECT count(*) FROM nflog_lineages l JOIN contact_points p ON p.org_id = l.org_id AND p.id = l.receiver
				WHERE l.org_id = $1 AND p.uid = 'cp-x' AND l.closed_at IS NULL`, e.org); n != 0 {
				t.Errorf("%d open cp-x lineages, want closed", n)
			}
			if e.q("SELECT paused::text FROM alert_rules WHERE id = $1", a) != "true" {
				t.Fatal("the rule is no longer paused")
			}
			e.oldCP(t, e.org, oldSoftDeleteContactPoint, uuid.UUID(e.org), x)
		})
	}
}
