//go:build itest

package eval_test

import (
	"bytes"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// seen records what the source saw per tick.
type seen struct {
	mu       sync.Mutex
	versions map[int64]int64 // tick ms → rule version
	bad      []string
}

// TestRuleLinksNotEvaluated is itest:rule-links-not-evaluated: a version that adds a link or
// changes only the title keeps the instance state; links never reach evaluation (T16-030,
// ALR-088).
func TestRuleLinksNotEvaluated(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			v1 := defaultSpec()
			id := e.createRule(t, v1)
			canon, err := json.Marshal(v1.Queries)
			if err != nil {
				t.Fatal(err)
			}
			s := &seen{versions: map[int64]int64{}}
			src := &evaltest.FakeSource{Fn: func(r *eval.Rule, at time.Time) (eval.Answer, error) {
				q, _ := json.Marshal(r.Spec.Queries)
				s.mu.Lock()
				s.versions[at.UnixMilli()] = r.Version
				if r.Spec.Links != nil || !bytes.Equal(q, canon) {
					s.bad = append(s.bad, at.String())
				}
				s.mu.Unlock()
				return valueA(r, at)
			}}
			a := e.start(t, nodeOpts{src: src})
			const iv = 30 * time.Second
			T0 := newest(id, iv, base)
			a.waitCommit(id, T0)
			v2 := v1
			v2.Links = []rulespec.Link{{Board: "checkout", Panel: "p-1", Refs: []string{"A"}, Origin: true,
				Source: rulespec.LinkSource{BoardVersion: 3, QueryHash: "sha256:7963f53dd069e91c26e85fa0a3de478e2ecf40df3ae2a58261078675437c796a"}}}
			e.saveRule(t, id, v2)
			waitFor(t, 5*time.Second, "v2 cached", func() bool { return a.inSnapshot(id, 2) })
			e.clock.Set(T0.Add(iv))
			a.waitCommit(id, T0.Add(iv))
			v3 := v2
			v3.Title = "renamed"
			e.saveRule(t, id, v3)
			waitFor(t, 5*time.Second, "v3 cached", func() bool { return a.inSnapshot(id, 3) })
			for k := 2; k <= 3; k++ {
				e.clock.Set(T0.Add(time.Duration(k) * iv))
				a.waitCommit(id, T0.Add(time.Duration(k)*iv))
			}
			if n := e.n(t, "SELECT count(*)::text FROM alert_transitions WHERE rule_id = $1", id); n != 1 {
				t.Errorf("%d transitions, want 1", n)
			}
			if e.q("SELECT (active_at = $2)::text FROM alert_instances WHERE rule_id = $1", id, T0) != "true" {
				t.Errorf("active_at moved from %v", T0)
			}
			s.mu.Lock()
			defer s.mu.Unlock()
			if len(s.bad) != 0 {
				t.Errorf("ticks %v saw links or other queries", s.bad)
			}
			want := []int64{1, 2, 3, 3}
			for k, v := range want {
				if got := s.versions[T0.Add(time.Duration(k)*iv).UnixMilli()]; got != v {
					t.Errorf("tick %d evaluated version %d, want %d (the head)", k, got, v)
				}
			}
			if v := e.q("SELECT body->>'version' FROM alert_events WHERE rule_id = $1", id); v != "1" {
				t.Errorf("event body version %s, want 1 (the head at T0)", v)
			}
		})
	}
}

// TestRuleChangeNotify: a saved rule is used from the next tick, at most 1 s after its commit
// (NOTIFY); a version written without one, after the next full refresh (plan #569 §4.2).
func TestRuleChangeNotify(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			v1 := defaultSpec()
			id := e.createRule(t, v1)
			a := e.start(t, nodeOpts{refresh: 2 * time.Second})
			a.waitCommit(id, newest(id, 30*time.Second, base))
			v2 := v1
			v2.Title = "second"
			e.saveRule(t, id, v2)
			if took := waitFor(t, 5*time.Second, "v2 cached", func() bool { return a.inSnapshot(id, 2) }); took > time.Second {
				t.Errorf("the saved version was cached %v after its commit, want ≤ 1 s", took)
			}
			v3 := v2
			v3.Title = "third"
			e.rawVersion(t, id, v3, false)
			took := waitFor(t, 5*time.Second, "v3 cached", func() bool { return a.inSnapshot(id, 3) })
			t.Logf("the silent version was cached after %v", took)
			if took > 3*time.Second {
				t.Errorf("the silent version was cached after %v, want by the next refresh (2 s)", took)
			}
		})
	}
}
