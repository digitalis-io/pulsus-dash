//go:build itest

package eval_test

import (
	"encoding/json"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// newest is the rule's newest grid tick at or before t.
func newest(id [16]byte, iv time.Duration, t time.Time) time.Time {
	return grid(id, iv, t.Add(time.Millisecond)).Add(-iv)
}

type missedJSON struct {
	First, Last int64
	N           int
	Reason      string
}

func ranges(t *testing.T, s string) []missedJSON {
	t.Helper()
	var out []missedJSON
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		t.Fatalf("missed_ranges %q: %v", s, err)
	}
	return out
}

// TestLeaderCatchupKill is itest:leader-catchup (kill): the standby takes over after the leader
// is killed and evaluates the newest due tick, late, with nothing missed (ENT-029).
func TestLeaderCatchupKill(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			id := e.createRule(t, defaultSpec())
			T0 := newest(id, 30*time.Second, base)
			e.clock.Set(T0.Add(time.Second)) // T0 runs on time
			a := e.start(t, nodeOpts{})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			b := e.start(t, nodeOpts{})
			a.waitCommit(id, T0)
			a.crash()
			e.clock.Set(T0.Add(42 * time.Second))
			T1 := T0.Add(30 * time.Second)
			waitFor(t, 20*time.Second, "B commits T1", func() bool { return b.committed(id, T1) })
			r := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT sum(evals)::text, sum(late)::text, sum(missed)::text FROM rule_eval_stats WHERE rule_id = $1", id)
			if r[0][0] != "2" || r[0][1] != "1" || r[0][2] != "0" {
				t.Errorf("evals, late, missed = %v, want 2, 1, 0", r[0])
			}
			tr := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT at::text, from_state, to_state FROM alert_transitions WHERE rule_id = $1", id)
			if len(tr) != 1 || tr[0][1] != "normal" || tr[0][2] != "firing" || e.q("SELECT ($1::timestamptz = $2)::text", tr[0][0], T0) != "true" {
				t.Errorf("transitions %v, want one normal→firing at %v", tr, T0)
			}
		})
	}
}

// TestLeaderCatchupWritesPaused is itest:leader-catchup (Postgres writes paused): the newest due
// tick is evaluated at its scheduled time once writes resume, late, the older one missed
// (ADR-0073 §6, T16-011).
func TestLeaderCatchupWritesPaused(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			id := e.createRule(t, defaultSpec())
			const iv = 30 * time.Second
			T0 := newest(id, iv, base)
			T1, T2 := T0.Add(iv), T0.Add(2*iv)
			e.clock.Set(T0.Add(time.Second)) // T0 runs on time
			src := &evaltest.FakeSource{Fn: func(_ *eval.Rule, at time.Time) (eval.Answer, error) {
				if !at.Before(T1) {
					return eval.Answer{Series: []eval.Series{series(jobA, 0)}}, nil
				}
				return valueA(nil, at)
			}}
			hook := &fencedHook{}
			a := e.start(t, nodeOpts{src: src, fenced: func(d leader.FencedDB) leader.FencedDB { hook.inner = d; return hook }})
			a.waitCommit(id, T0)
			var failing atomic.Bool
			failing.Store(true)
			hook.set(func(int) error {
				if failing.Load() {
					return errors.New("writes paused (test)")
				}
				return nil
			}, false)
			// Each step is 2 s past its tick: past the 1 s retry of a failed commit even when the
			// clock moved before the evaluator handled the failure.
			for _, at := range []time.Time{T1.Add(2 * time.Second), T2.Add(2 * time.Second)} {
				n := hook.calls()
				e.clock.Set(at)
				waitFor(t, 10*time.Second, "a failed write", func() bool { return hook.calls() > n })
			}
			failing.Store(false)
			e.clock.Set(T0.Add(72 * time.Second))
			a.waitCommit(id, T2)
			r := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT sum(evals)::text, sum(late)::text, sum(missed)::text FROM rule_eval_stats WHERE rule_id = $1", id)
			if r[0][0] != "2" || r[0][1] != "1" || r[0][2] != "1" {
				t.Errorf("evals, late, missed = %v, want 2, 1, 1", r[0])
			}
			got := ranges(t, e.q("SELECT missed_ranges::text FROM rule_eval_stats WHERE rule_id = $1 AND missed > 0", id))
			if len(got) != 1 || got[0] != (missedJSON{First: T1.UnixMilli(), Last: T1.UnixMilli(), N: 1, Reason: "notRun"}) {
				t.Errorf("missed_ranges %+v, want one notRun range of T1", got)
			}
			if e.q("SELECT (last_eval_at = $2)::text FROM alert_rules WHERE id = $1", id, T2) != "true" {
				t.Errorf("last_eval_at %s, want %v", e.q("SELECT last_eval_at::text FROM alert_rules WHERE id = $1", id), T2)
			}
			tr := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT (extract(epoch FROM at) * 1000)::bigint::text, from_state, to_state FROM alert_transitions WHERE rule_id = $1 ORDER BY at", id)
			want := [][]string{{itoa(T0.UnixMilli()), "normal", "firing"}, {itoa(T2.UnixMilli()), "firing", "resolved"}}
			if len(tr) != 2 || tr[0][0] != want[0][0] || tr[0][2] != "firing" || tr[1][0] != want[1][0] || tr[1][2] != "resolved" {
				t.Errorf("transitions %v, want %v (none at T1)", tr, want)
			}
		})
	}
}
