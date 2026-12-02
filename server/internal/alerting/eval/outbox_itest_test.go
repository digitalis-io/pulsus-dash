//go:build itest

package eval_test

import (
	"errors"
	"strconv"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func itoa(v int64) string { return strconv.FormatInt(v, 10) }

// TestOutboxDoubleCommit is itest:outbox-idempotency: the same tick's batch committed twice adds
// nothing (ADR-0073 §4).
func TestOutboxDoubleCommit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			id := e.createRule(t, defaultSpec())
			hook := &fencedHook{twice: true}
			a := e.start(t, nodeOpts{fenced: func(d leader.FencedDB) leader.FencedDB { hook.inner = d; return hook }})
			a.waitCommit(id, newest(id, 30*time.Second, base))
			for table, want := range map[string]int{"alert_events": 1, "alert_transitions": 1} {
				if n := e.n(t, "SELECT count(*)::text FROM "+table+" WHERE rule_id = $1", id); n != want {
					t.Errorf("%d rows in %s, want %d", n, table, want)
				}
			}
			if n := e.n(t, "SELECT sum(evals)::text FROM rule_eval_stats WHERE rule_id = $1", id); n != 1 {
				t.Errorf("evals %d, want 1", n)
			}
		})
	}
}

// TestOutboxAmbiguousCommit is itest:outbox-idempotency: a commit whose reply is lost is not run
// again; the next tick is evaluated normally (T16-007).
func TestOutboxAmbiguousCommit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			id := e.createRule(t, defaultSpec())
			hook := &fencedHook{}
			hook.after = func(n int) error {
				if n == 1 {
					return errors.New("store: commit: reply lost (test)")
				}
				return nil
			}
			src := &evaltest.FakeSource{Fn: valueA}
			a := e.start(t, nodeOpts{src: src, fenced: func(d leader.FencedDB) leader.FencedDB { hook.inner = d; return hook }})
			T0 := newest(id, 30*time.Second, base)
			waitFor(t, 15*time.Second, "the ambiguous commit", func() bool { return a.log.count("alerting_commit_failed") >= 1 })
			// Past the failed commit's 1 s retry; T1 is still the newest due tick.
			e.clock.Set(T0.Add(32 * time.Second))
			a.waitCommit(id, T0.Add(30*time.Second))
			if n := e.n(t, "SELECT count(*)::text FROM alert_events WHERE rule_id = $1", id); n != 1 {
				t.Errorf("%d events, want 1", n)
			}
			if n := src.Calls(id, T0); n != 1 {
				t.Errorf("%d calls for T0, want 1", n)
			}
			if n := e.n(t, "SELECT sum(evals)::text FROM rule_eval_stats WHERE rule_id = $1", id); n != 2 {
				t.Errorf("evals %d, want 2 (T0 once, T1)", n)
			}
		})
	}
}
