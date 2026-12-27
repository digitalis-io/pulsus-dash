package eval_test

import (
	"errors"
	"maps"
	"reflect"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestMetadataRefresh: a pause, an owner change and a binding change take effect at the next
// refresh without a new version and without compiling again (plan #569 §4.2).
func TestMetadataRefresh(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
			return eval.Answer{Series: []eval.Series{series(jobA, 1)}}, nil
		}}
		id := db.addRule(t, uuid.UUID{}, defaultSpec())
		h := newHarness(t, db, src, eval.Options{Workers: 4})
		r0, ok := h.ev.Rule(id)
		if !ok {
			t.Fatal("rule not in the snapshot")
		}
		if r0.Paused || r0.Binding != testBinding {
			t.Fatalf("rule %+v: want unpaused on the default binding", *r0)
		}
		h.until(5*time.Second, "first tick", func() bool { return len(h.commitsOf(id)) == 1 })

		team, sa, newBinding := uuid.New(), uuid.New(), uuid.New()
		db.setRef(id, func(r *core.EvalRuleRef) { r.Paused, r.OwnerSA, r.OwnerTeam = true, sa, &team })
		db.mu.Lock()
		db.bindings[testOrg] = []core.TenantBinding{{OrgID: testOrg, ID: newBinding, Slug: "default"}}
		db.mu.Unlock()
		if err := h.ev.Refresh(h.ctx); err != nil {
			t.Fatal(err)
		}
		r1, _ := h.ev.Rule(id)
		if !r1.Paused || r1.OwnerSA != sa || r1.OwnerTeam == nil || *r1.OwnerTeam != team || r1.Binding != newBinding {
			t.Errorf("after the refresh %+v: want paused, owner %s, team %s, binding %s", *r1, sa, team, newBinding)
		}
		if n := h.ev.Compiles(); n != 1 {
			t.Errorf("%d compiles, want 1 (same version)", n)
		}
		before := src.CallsOf(id)
		next := grid(id, 30*time.Second, time.Now())
		h.until(40*time.Second, "paused tick", func() bool { return h.committed(id, next) })
		if n := src.CallsOf(id); n != before {
			t.Errorf("the source was called %d times for the paused rule, want 0", n-before)
		}
		if _, st, ok := db.instance(id, jobA, false); !ok || st.State != "paused" {
			t.Errorf("instance state %q (%v), want paused", st.State, ok)
		}

		db.setRef(id, func(r *core.EvalRuleRef) { r.Paused = false })
		if err := h.ev.Refresh(h.ctx); err != nil {
			t.Fatal(err)
		}
		next = next.Add(30 * time.Second)
		h.until(40*time.Second, "unpaused tick", func() bool { return h.committed(id, next) })
		if src.Calls(id, next) != 1 {
			t.Errorf("the unpaused rule's tick called the source %d times, want 1", src.Calls(id, next))
		}
	})
}

// TestLinksCleared: the cache never hands links to evaluation, and a version that changes only
// links or the title compiles to the same queries and core rule (T16-030).
func TestLinksCleared(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		v1 := defaultSpec()
		id := db.addRule(t, uuid.UUID{}, v1)
		h := newHarness(t, db, &evaltest.FakeSource{}, eval.Options{})
		r1, _ := h.ev.Rule(id)
		v2 := v1
		v2.Links = []rulespec.Link{
			{Board: "b1", Panel: "p1", Refs: []string{"A"}, Origin: true, Source: rulespec.LinkSource{BoardVersion: 1, QueryHash: "sha256:00"}},
			{Board: "b2", Panel: "p2", Refs: []string{"A"}, Source: rulespec.LinkSource{BoardVersion: 3, QueryHash: "sha256:01"}},
		}
		db.addRule(t, id, v2)
		if err := h.ev.Refresh(h.ctx); err != nil {
			t.Fatal(err)
		}
		r2, _ := h.ev.Rule(id)
		v3 := v1
		v3.Title = "renamed"
		db.addRule(t, id, v3)
		if err := h.ev.Refresh(h.ctx); err != nil {
			t.Fatal(err)
		}
		r3, _ := h.ev.Rule(id)
		for i, r := range []*eval.Rule{r1, r2, r3} {
			if r == nil {
				t.Fatalf("version %d not in the snapshot", i+1)
			}
			if r.Version != int64(i+1) {
				t.Errorf("version %d, want %d", r.Version, i+1)
			}
			if r.Spec.Links != nil {
				t.Errorf("version %d: links %v, want nil", i+1, r.Spec.Links)
			}
			if !reflect.DeepEqual(r.Spec.Queries, r1.Spec.Queries) || !reflect.DeepEqual(r.Core, r1.Core) {
				t.Errorf("version %d: queries or core rule differ from version 1", i+1)
			}
		}
	})
}

// TestSkippedRules: a rule the core does not evaluate, one with an unknown binding and one of a
// newer schema are left out, each logged once over three refreshes (plan #569 §4.2).
func TestSkippedRules(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		anomaly := defaultSpec()
		anomaly.Kind, anomaly.Condition = "anomaly", rulespec.Condition{Type: "anomaly", MinScore: ptr(0.5)}
		a := db.addRule(t, uuid.UUID{}, anomaly)
		unknown := defaultSpec()
		unknown.Tenant = ptr("nowhere")
		u := db.addRule(t, uuid.UUID{}, unknown)
		canon, err := rulespec.Canonical(defaultSpec())
		if err != nil {
			t.Fatal(err)
		}
		s := db.addRaw(uuid.UUID{}, canon, rulespec.SchemaVersion+1)
		ok := db.addRule(t, uuid.UUID{}, defaultSpec())
		h := newHarness(t, db, &evaltest.FakeSource{}, eval.Options{})
		for range 2 {
			if err := h.ev.Refresh(h.ctx); err != nil {
				t.Fatal(err)
			}
		}
		for _, id := range []uuid.UUID{a, u, s} {
			if _, in := h.ev.Rule(id); in {
				t.Errorf("rule %s is in the snapshot", id)
			}
		}
		if _, in := h.ev.Rule(ok); !in {
			t.Error("the valid rule is not in the snapshot")
		}
		skipped := h.log.find("alerting_rule_skipped")
		if len(skipped) != 3 {
			t.Fatalf("%d alerting_rule_skipped, want 3: %+v", len(skipped), skipped)
		}
		seen := map[string]bool{}
		for _, e := range skipped {
			seen[e.attrs["rule"].(string)] = true
			if e.attrs["reason"] == nil || e.attrs["version"] == nil {
				t.Errorf("log %+v lacks reason or version", e.attrs)
			}
		}
		for _, id := range []uuid.UUID{a, u, s} {
			if !seen[id.String()] {
				t.Errorf("rule %s not logged", id)
			}
		}
	})
}

// skippedRules reads dash_alerting_rules_skipped by reason.
func skippedRules(t *testing.T, reg *prometheus.Registry) map[string]float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]float64{}
	for _, mf := range mfs {
		if mf.GetName() != "dash_alerting_rules_skipped" {
			continue
		}
		for _, m := range mf.GetMetric() {
			for _, l := range m.GetLabel() {
				if l.GetName() == "reason" {
					out[l.GetValue()] = m.GetGauge().GetValue()
				}
			}
		}
	}
	return out
}

// TestTooNewRuleIsCounted (#888 A3d): a live rule of a newer spec version is left out, logged once
// and counted by dash_alerting_rules_skipped{reason}, as every other reason is, an unknown binding
// included; the others are evaluated. Every refresh sets every reason, so a rule fixed or deleted
// is no longer counted.
func TestTooNewRuleIsCounted(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		canon, err := rulespec.Canonical(defaultSpec())
		if err != nil {
			t.Fatal(err)
		}
		tooNew := db.addRaw(uuid.UUID{}, canon, 3)
		two := defaultSpec()
		two.Queries[0].ScrapeMs = ptr(int64(60_000))
		twoCanon, err := rulespec.Canonical(two)
		if err != nil {
			t.Fatal(err)
		}
		evaluated := []uuid.UUID{db.addRule(t, uuid.UUID{}, defaultSpec()), db.addRaw(uuid.UUID{}, twoCanon, 2)}
		m, reg := metricsFor(t)
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 4, Metrics: m})
		check := func(when string, want map[string]float64) {
			t.Helper()
			all := map[string]float64{"decode": 0, "schema_too_new": 0, "unsupported": 0, "invalid": 0, "unknown_binding": 0}
			maps.Copy(all, want)
			if got := skippedRules(t, reg); !maps.Equal(got, all) {
				t.Errorf("%s: dash_alerting_rules_skipped %v, want %v", when, got, all)
			}
		}
		refresh := func() {
			t.Helper()
			if err := h.ev.Refresh(h.ctx); err != nil {
				t.Fatal(err)
			}
		}
		check("at the start", map[string]float64{"schema_too_new": 1})
		refresh()
		check("after a second refresh", map[string]float64{"schema_too_new": 1})
		if logged := h.log.find("alerting_rule_skipped"); len(logged) != 1 {
			t.Errorf("%d alerting_rule_skipped, want 1: %+v", len(logged), logged)
		}
		h.until(40*time.Second, "both other rules' ticks", func() bool {
			return len(h.commitsOf(evaluated[0])) > 0 && len(h.commitsOf(evaluated[1])) > 0
		})
		if _, in := h.ev.Rule(tooNew); in {
			t.Error("the rule of version 3 is in the snapshot")
		}

		unknown := defaultSpec()
		unknown.Tenant = ptr("nowhere")
		u := db.addRule(t, uuid.UUID{}, unknown)
		broken := db.addRaw(uuid.UUID{}, []byte(`{"title":1}`), 1)
		refresh()
		check("with an unknown binding and a broken spec", map[string]float64{"schema_too_new": 1, "unknown_binding": 1, "decode": 1})

		// Fixed by a new version, or deleted: 0 again.
		db.addRule(t, u, defaultSpec())
		db.addRule(t, broken, defaultSpec())
		db.removeRule(tooNew)
		refresh()
		check("fixed and deleted", nil)
	})
}

// TestPauseReadAtTick (#632 review r1 #3): a tick reads the rule's pause flag itself, so a pause
// committed before a due tick is honoured even while the cache still holds the unpaused rule (no
// refresh), and so is a resume.
func TestPauseReadAtTick(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
			return eval.Answer{Series: []eval.Series{series(jobA, 1)}}, nil
		}}
		id := db.addRule(t, uuid.UUID{}, defaultSpec())
		h := newHarness(t, db, src, eval.Options{Workers: 4})
		h.until(5*time.Second, "first tick", func() bool { return len(h.commitsOf(id)) == 1 })
		db.setRef(id, func(r *core.EvalRuleRef) { r.Paused = true }) // committed; the cache is not refreshed
		if r, _ := h.ev.Rule(id); r.Paused {
			t.Fatal("the cache already holds the pause")
		}
		before := src.CallsOf(id)
		next := grid(id, 30*time.Second, time.Now())
		h.until(40*time.Second, "paused tick", func() bool { return h.committed(id, next) })
		if n := src.CallsOf(id); n != before {
			t.Errorf("the source was called %d times after the pause committed, want 0", n-before)
		}
		if _, st, ok := db.instance(id, jobA, false); !ok || st.State != "paused" {
			t.Errorf("instance state %q (%v), want paused", st.State, ok)
		}
		db.setRef(id, func(r *core.EvalRuleRef) { r.Paused = false })
		next = next.Add(30 * time.Second)
		h.until(40*time.Second, "resumed tick", func() bool { return h.committed(id, next) })
		if src.Calls(id, next) != 1 {
			t.Errorf("the resumed tick called the source %d times, want 1", src.Calls(id, next))
		}
	})
}

// TestPauseReadFailureSkipsTick (#632 review r2 R1-3): with a stale unpaused cache and a failing
// pause read, a due tick runs no query and writes nothing; once the read recovers while the rule
// is still paused, the tick commits Paused, still with no query; after the resume the query runs.
func TestPauseReadFailureSkipsTick(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
			return eval.Answer{Series: []eval.Series{series(jobA, 1)}}, nil
		}}
		id := db.addRule(t, uuid.UUID{}, defaultSpec())
		h := newHarness(t, db, src, eval.Options{Workers: 4})
		h.until(5*time.Second, "first tick", func() bool { return len(h.commitsOf(id)) == 1 })
		db.setRef(id, func(r *core.EvalRuleRef) { r.Paused = true }) // committed; the cache still reads unpaused
		db.mu.Lock()
		db.pauseErr = errors.New("read failed")
		db.mu.Unlock()
		before := src.CallsOf(id)
		next := grid(id, 30*time.Second, time.Now())
		time.Sleep(time.Until(next) + 5*time.Second)
		for range 6 {
			_ = h.pass()
			time.Sleep(500 * time.Millisecond)
		}
		if n := src.CallsOf(id); n != before {
			t.Fatalf("the source was called %d times with a failing pause read, want 0", n-before)
		}
		if h.committed(id, next) {
			t.Fatal("the tick was committed with a failing pause read")
		}
		db.mu.Lock()
		db.pauseErr = nil
		db.mu.Unlock()
		h.until(10*time.Second, "the paused tick after recovery", func() bool { return h.committed(id, next) })
		if n := src.CallsOf(id); n != before {
			t.Errorf("the source was called %d times for the still-paused rule, want 0", n-before)
		}
		if _, st, ok := db.instance(id, jobA, false); !ok || st.State != "paused" {
			t.Errorf("instance state %q (%v), want paused", st.State, ok)
		}
		db.setRef(id, func(r *core.EvalRuleRef) { r.Paused = false })
		next = next.Add(30 * time.Second)
		h.until(40*time.Second, "resumed tick", func() bool { return h.committed(id, next) })
		if src.Calls(id, next) != 1 {
			t.Errorf("the resumed tick called the source %d times, want 1", src.Calls(id, next))
		}
	})
}

// TestEvaluatorBindings (#593 issue AC 2): the prober's set is every PulsusDB binding of every
// organisation with a rule in the last refresh, the rule's own binding or not; organisations with
// no rule, or only a heartbeat, are left out.
func TestEvaluatorBindings(t *testing.T) {
	db := newFakeDB()
	org2 := core.OrgID(uuid.MustParse("01938a3b-0000-7000-8000-0000000000b2"))
	org3 := core.OrgID(uuid.MustParse("01938a3b-0000-7000-8000-0000000000b3"))
	bind := func(org core.OrgID, slug, kind string) core.TenantBinding {
		return core.TenantBinding{OrgID: org, ID: uuid.New(), Slug: slug, DatasourceURL: "http://" + slug, Kind: kind}
	}
	a, b, v := bind(testOrg, "a", "pulsusdb"), bind(testOrg, "b", "pulsusdb"), bind(testOrg, "v", "virtual")
	db.bindings = map[core.OrgID][]core.TenantBinding{testOrg: {a, b, v}, org2: {bind(org2, "c", "pulsusdb")},
		org3: {bind(org3, "d", "pulsusdb")}}
	db.hbOrgs = []core.OrgID{org3}
	s := defaultSpec()
	s.Tenant = ptr("a")
	id := db.addRule(t, uuid.UUID{}, s)
	h := newHarness(t, db, &evaltest.FakeSource{}, eval.Options{})
	if got := h.ev.Bindings(); !reflect.DeepEqual(got, []core.TenantBinding{a, b}) {
		t.Errorf("Bindings() = %v, want [org1/a org1/b]", got)
	}
	got := h.ev.Bindings()
	if len(got) > 0 {
		got[0].Slug = "mutated"
		if h.ev.Bindings()[0].Slug != "a" {
			t.Error("Bindings() is not a copy")
		}
	}
	db.mu.Lock()
	delete(db.refs, id)
	db.mu.Unlock()
	if err := h.ev.Refresh(h.ctx); err != nil {
		t.Fatal(err)
	}
	if got := h.ev.Bindings(); len(got) != 0 {
		t.Errorf("Bindings() = %v after the only rule was deleted, want []", got)
	}
}
