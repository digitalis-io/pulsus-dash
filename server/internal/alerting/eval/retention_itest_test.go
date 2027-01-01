//go:build itest

package eval_test

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/ruleyaml"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

const minute = time.Minute

// minuteSpec is the default rule at a 1 min interval.
func minuteSpec() rulespec.Rule {
	s := defaultSpec()
	s.Interval = "1m"
	return s
}

// at is base plus k minutes.
func at(k int) time.Time { return base.Add(time.Duration(k) * minute) }

// stepTo sets the clock to base + k min and waits until n committed each rule's newest tick.
func (e *ienv) stepTo(n *node, k int, ids ...uuid.UUID) {
	n.t.Helper()
	e.clock.Set(at(k))
	for _, id := range ids {
		n.waitCommit(id, newest(id, minute, at(k)))
	}
}

// stepTick is the rule's tick evaluated at step k (the newest at or before base + k min).
func stepTick(id uuid.UUID, k int) time.Time { return newest(id, minute, at(k)) }

func lhOf(labels []keyhash.Label) [8]byte { return hash8(keyhash.Labels(labels)) }

// rangesOf returns every missed range of a rule, in hour order.
func (e *ienv) rangesOf(t *testing.T, id uuid.UUID) []missedJSON {
	t.Helper()
	rows := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT missed_ranges::text FROM rule_eval_stats WHERE rule_id = $1 ORDER BY hour", id)
	var out []missedJSON
	for _, r := range rows {
		out = append(out, ranges(t, r[0])...)
	}
	return out
}

// noKeyTwice checks that no outbox key was written twice.
func (e *ienv) noKeyTwice(t *testing.T) {
	t.Helper()
	if e.q("SELECT (count(*) = count(DISTINCT idem_key))::text FROM alert_events") != "true" {
		t.Error("an idem_key was written twice")
	}
}

// TestRuleReentersSnapshot: rules left out of the snapshot (binding gone, a version that does not
// compile) and back in the same term continue from their durable state (plan #569 r3 #1).
func TestRuleReentersSnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			ps := minuteSpec()
			ps.For = "5m"
			p := e.createRule(t, ps)
			fs := minuteSpec()
			f := e.createRule(t, fs)
			a := e.start(t, nodeOpts{refresh: time.Second})
			e.stepTo(a, 0, p, f)
			e.stepTo(a, 1, p, f)
			e.deleteBinding(t)
			waitFor(t, 5*time.Second, "both left out", func() bool { return !a.inSnapshot(p, 0) && !a.inSnapshot(f, 0) })
			e.clock.Set(at(2))
			time.Sleep(1500 * time.Millisecond)
			e.clock.Set(at(3))
			e.restoreBinding(t)
			waitFor(t, 5*time.Second, "both back", func() bool { return a.inSnapshot(p, 0) && a.inSnapshot(f, 0) })
			for k := 3; k <= 6; k++ {
				e.stepTo(a, k, p, f)
			}
			anomaly := fs
			anomaly.Kind, anomaly.Condition = "anomaly", rulespec.Condition{Type: "anomaly", MinScore: ptr(0.5)}
			e.rawVersion(t, f, anomaly, true)
			waitFor(t, 5*time.Second, "F left out", func() bool { return !a.inSnapshot(f, 0) })
			e.stepTo(a, 7, p)
			e.clock.Set(at(8))
			e.rawVersion(t, f, fs, true)
			waitFor(t, 5*time.Second, "F back", func() bool { return a.inSnapshot(f, 3) })
			e.stepTo(a, 8, p, f)

			p0, f0 := newest(p, minute, at(0)), newest(f, minute, at(0))
			tr := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT (extract(epoch FROM at) * 1000)::bigint::text, from_state, to_state FROM alert_transitions WHERE rule_id = $1 ORDER BY at", p)
			if len(tr) != 2 || tr[0][0] != itoa(p0.UnixMilli()) || tr[0][2] != "pending" || tr[1][0] != itoa(p0.Add(5*minute).UnixMilli()) || tr[1][2] != "firing" {
				t.Errorf("P transitions %v, want pending at %v and firing at %v", tr, p0, p0.Add(5*minute))
			}
			if n := e.n(t, "SELECT count(*)::text FROM alert_events WHERE rule_id = $1 AND body->>'to' = 'firing'", p); n != 1 {
				t.Errorf("%d pending→firing events of P, want 1", n)
			}
			if n := e.n(t, "SELECT count(*)::text FROM alert_transitions WHERE rule_id = $1", f); n != 1 {
				t.Errorf("%d transitions of F, want 1 (normal→firing at %v)", n, f0)
			}
			if n := e.n(t, "SELECT count(*)::text FROM alert_events WHERE rule_id = $1", f); n != 1 {
				t.Errorf("%d events of F, want 1", n)
			}
			for id, want := range map[uuid.UUID]time.Time{p: p0, f: f0} {
				if e.q("SELECT (active_at = $2)::text FROM alert_instances WHERE rule_id = $1", id, want) != "true" {
					t.Errorf("rule %s: active_at moved from %v", id, want)
				}
			}
			ms := func(id uuid.UUID, k int) int64 { return newest(id, minute, at(k)).UnixMilli() }
			if got := e.rangesOf(t, p); len(got) != 1 || got[0] != (missedJSON{ms(p, 2), ms(p, 2), 1, "notRun"}) {
				t.Errorf("P missed %+v, want the tick of minute 2, notRun", got)
			}
			if got := e.rangesOf(t, f); len(got) != 2 || got[0] != (missedJSON{ms(f, 2), ms(f, 2), 1, "notRun"}) || got[1] != (missedJSON{ms(f, 7), ms(f, 7), 1, "notRun"}) {
				t.Errorf("F missed %+v, want the ticks of minutes 2 and 7, notRun", got)
			}
			e.noKeyTwice(t)
		})
	}
}

// TestRuleReentersWhileInFlight: a rule that leaves and re-enters the snapshot while its query is
// in flight is never dispatched twice; the stale result is discarded and the rule continues from
// its durable state (plan #569 r5 #2).
func TestRuleReentersWhileInFlight(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			r := e.createRule(t, minuteSpec())
			var block, low atomic.Bool
			src := &evaltest.FakeSource{
				Fn: func(rr *eval.Rule, at time.Time) (eval.Answer, error) {
					if low.Load() {
						return eval.Answer{Series: []eval.Series{series(jobA, 0)}}, nil
					}
					return valueA(rr, at)
				},
				Hang: func(*eval.Rule) (bool, bool) { return block.Load(), true },
			}
			a := e.start(t, nodeOpts{src: src, refresh: time.Second})
			e.stepTo(a, 0, r)
			block.Store(true)
			e.clock.Set(at(1))
			waitFor(t, 5*time.Second, "the T1 query", func() bool { return src.Live() == 1 })
			e.deleteBinding(t)
			waitFor(t, 5*time.Second, "R left out", func() bool { return !a.inSnapshot(r, 0) })
			e.restoreBinding(t)
			waitFor(t, 5*time.Second, "R back", func() bool { return a.inSnapshot(r, 0) })
			time.Sleep(1500 * time.Millisecond)
			if n := src.CallsOf(r); n != 2 {
				t.Errorf("%d calls while the T1 query is in flight, want 2 (T0, T1)", n)
			}
			e.clock.Set(at(2))
			low.Store(true)
			block.Store(false)
			src.Release()
			T1, T2 := newest(r, minute, at(1)), newest(r, minute, at(2))
			a.waitCommit(r, T2)
			if src.MaxConcurrent(r) != 1 {
				t.Errorf("%d calls of R at once, want 1", src.MaxConcurrent(r))
			}
			if a.committed(r, T1) {
				t.Error("the stale T1 result was committed")
			}
			if n := e.n(t, "SELECT count(*)::text FROM alert_transitions WHERE rule_id = $1 AND at = $2", r, T1); n != 0 {
				t.Errorf("%d transitions at T1, want 0", n)
			}
			tr := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT (extract(epoch FROM at) * 1000)::bigint::text, from_state, to_state FROM alert_transitions WHERE rule_id = $1 ORDER BY at", r)
			if len(tr) != 2 || tr[1][0] != itoa(T2.UnixMilli()) || tr[1][1] != "firing" || tr[1][2] != "resolved" {
				t.Errorf("transitions %v, want normal→firing at T0 and firing→resolved at T2", tr)
			}
			e.noKeyTwice(t)
		})
	}
}

// TestDeleteIgnoresStaleAck (#640 §4.2, replacing plan #569 r2 #1's skip): the evaluator deletes
// only Normal rows, which are never effectively acked, so an ack bit written just before the
// transaction that deletes an idle Normal instance does not keep it: the row goes at the 15 min
// mark and the leader drops it from memory.
func TestDeleteIgnoresStaleAck(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			spec := minuteSpec()
			spec.NoData = ptr("ignore")
			id := e.createRule(t, spec)
			src := &evaltest.FakeSource{Fn: func(_ *eval.Rule, tick time.Time) (eval.Answer, error) {
				if tick.Before(stepTick(id, 1)) {
					return eval.Answer{Series: []eval.Series{series(jobA, 0), series(jobB, 1)}}, nil
				}
				return eval.Answer{Series: []eval.Series{series(jobB, 1)}}, nil
			}}
			hook := &fencedHook{}
			a := e.start(t, nodeOpts{src: src, fenced: func(d leader.FencedDB) leader.FencedDB { hook.inner = d; return hook }})
			lh := lhOf(jobA)
			for k := 0; k <= 15; k++ {
				e.stepTo(a, k, id)
			}
			idle := newest(id, minute, at(1))
			if e.q("SELECT (idle_since = $3)::text FROM alert_instances WHERE rule_id = $1 AND labels_hash = $2", id, lh[:], idle) != "true" {
				t.Fatalf("a's idle_since %s, want %v", e.q("SELECT idle_since::text FROM alert_instances WHERE rule_id = $1 AND labels_hash = $2", id, lh[:]), idle)
			}
			var once sync.Once
			acker := uuid.New()
			hook.set(func(int) error {
				once.Do(func() {
					storetest.OrgExec(t, e.tdb.OwnerURL, e.org, "UPDATE alert_instances SET flags = flags | 1, acked_by = $3, acked_at = now() WHERE rule_id = $1 AND labels_hash = $2", id, lh[:], acker)
				})
				return nil
			}, false)
			e.stepTo(a, 16, id) // the deleting tick
			if _, ok := e.instanceState(t, id, lh); ok {
				t.Fatal("the Normal instance with a stale ack bit was kept, want deleted")
			}
			e.stepTo(a, 17, id)
			if _, ok := e.instanceState(t, id, lh); ok {
				t.Error("a written again after its delete, want gone from memory too")
			}
		})
	}
}

// TestAbsenceRetainedAcrossTakeover: an absent instance of an absence rule is kept through a
// takeover and fires at its scheduled time on the new leader (plan #569 r1 #1).
func TestAbsenceRetainedAcrossTakeover(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			spec := minuteSpec()
			spec.Kind, spec.Condition = "absence", rulespec.Condition{Type: "noData", Ref: ptr("A"), Over: ptr("10m")}
			id := e.createRule(t, spec)
			src := &evaltest.FakeSource{Fn: func(_ *eval.Rule, tick time.Time) (eval.Answer, error) {
				if tick.Before(stepTick(id, 1)) {
					return eval.Answer{Series: []eval.Series{series(jobA, 1), series(jobB, 1)}}, nil
				}
				return eval.Answer{Series: []eval.Series{series(jobB, 1)}}, nil
			}}
			a := e.start(t, nodeOpts{src: src})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			b := e.start(t, nodeOpts{src: src})
			for k := 0; k <= 7; k++ {
				e.stepTo(a, k, id)
			}
			a.crash()
			for k := 8; k <= 11; k++ {
				e.clock.Set(at(k))
				waitFor(t, 20*time.Second, "B commits", func() bool { return b.committed(id, newest(id, minute, at(k))) })
			}
			T0 := newest(id, minute, at(1))
			la := lhOf(jobA)
			tr := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT (extract(epoch FROM at) * 1000)::bigint::text, from_state, to_state FROM alert_transitions WHERE rule_id = $1 AND labels_hash = $2", id, la[:])
			if len(tr) != 1 || tr[0][0] != itoa(T0.Add(10*minute).UnixMilli()) || tr[0][1] != "normal" || tr[0][2] != "firing" {
				t.Errorf("a's transitions %v, want normal→firing at %v", tr, T0.Add(10*minute))
			}
			if n := e.n(t, "SELECT count(*)::text FROM alert_events WHERE rule_id = $1 AND labels_hash = $2", id, la[:]); n != 1 {
				t.Errorf("%d events of a, want 1", n)
			}
			if st, _ := e.instanceState(t, id, lhOf(jobB)); st != "normal" {
				t.Errorf("b %s, want normal", st)
			}
		})
	}
}

// TestIdleDeleteAcrossTakeover: idle_since survives a takeover; the row is deleted 15 min after it.
func TestIdleDeleteAcrossTakeover(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			spec := minuteSpec()
			spec.NoData = ptr("ignore")
			id := e.createRule(t, spec)
			src := &evaltest.FakeSource{Fn: func(_ *eval.Rule, tick time.Time) (eval.Answer, error) {
				if tick.Before(stepTick(id, 1)) {
					return eval.Answer{Series: []eval.Series{series(jobA, 0), series(jobB, 1)}}, nil
				}
				return eval.Answer{Series: []eval.Series{series(jobB, 1)}}, nil
			}}
			a := e.start(t, nodeOpts{src: src})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			b := e.start(t, nodeOpts{src: src})
			for k := 0; k <= 9; k++ {
				e.stepTo(a, k, id)
			}
			a.crash()
			T0 := newest(id, minute, at(1))
			lh := lhOf(jobA)
			for k := 10; k <= 16; k++ {
				e.clock.Set(at(k))
				waitFor(t, 20*time.Second, "B commits", func() bool { return b.committed(id, newest(id, minute, at(k))) })
				if k == 10 && e.q("SELECT (idle_since = $3)::text FROM alert_instances WHERE rule_id = $1 AND labels_hash = $2", id, lh[:], T0) != "true" {
					t.Errorf("idle_since on B %s, want %v", e.q("SELECT idle_since::text FROM alert_instances WHERE rule_id = $1 AND labels_hash = $2", id, lh[:]), T0)
				}
				_, ok := e.instanceState(t, id, lh)
				if k < 16 && !ok {
					t.Fatalf("a deleted at minute %d, before 15 min idle", k)
				}
				if k == 16 && ok {
					t.Error("a kept after 15 min idle, want deleted")
				}
			}
		})
	}
}

// TestPlaceholderVsEmptyLabels: the rule-level placeholder and a series without labels are two
// instances with their own keys, before and after a takeover (plan #569 r1 #4).
func TestPlaceholderVsEmptyLabels(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			spec := minuteSpec()
			spec.NoData = ptr("alert")
			id := e.createRule(t, spec)
			src := &evaltest.FakeSource{Fn: func(_ *eval.Rule, tick time.Time) (eval.Answer, error) {
				if !tick.Before(stepTick(id, 3)) && tick.Before(stepTick(id, 5)) {
					return eval.Answer{Series: []eval.Series{series(nil, 1)}}, nil
				}
				return eval.Answer{}, nil
			}}
			a := e.start(t, nodeOpts{src: src})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			b := e.start(t, nodeOpts{src: src})
			ph, empty := eval.PlaceholderHash(id), lhOf(nil)
			e.stepTo(a, 0, id)
			e.stepTo(a, 1, id)
			e.stepTo(a, 2, id)
			if st, _ := e.instanceState(t, id, ph); st != "nodata" {
				t.Errorf("placeholder %s after three ticks without a series, want nodata", st)
			}
			e.stepTo(a, 3, id)
			if st, _ := e.instanceState(t, id, ph); st != "normal" {
				t.Errorf("placeholder %s after a series answer, want normal", st)
			}
			if st, _ := e.instanceState(t, id, empty); st != "firing" {
				t.Errorf("empty-label series %s, want firing", st)
			}
			e.stepTo(a, 4, id)
			e.stepTo(a, 5, id)
			a.crash()
			for k := 6; k <= 7; k++ { // the run without data goes on with the next leader
				e.clock.Set(at(k))
				waitFor(t, 20*time.Second, "B commits", func() bool { return b.committed(id, newest(id, minute, at(k))) })
			}
			rows := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT encode(labels_hash, 'hex'), is_placeholder::text, eval_state->>'state' FROM alert_instances WHERE rule_id = $1 ORDER BY is_placeholder", id)
			if len(rows) != 2 {
				t.Fatalf("%d instances, want 2: %v", len(rows), rows)
			}
			if rows[0][0] != hexOf(empty) || rows[0][1] != "false" || rows[0][2] != "nodata" {
				t.Errorf("empty-label instance %v, want hash %s, not placeholder, nodata", rows[0], hexOf(empty))
			}
			if rows[1][0] != hexOf(ph) || rows[1][1] != "true" || rows[1][2] != "nodata" {
				t.Errorf("placeholder %v, want hash %s, placeholder, nodata", rows[1], hexOf(ph))
			}
			if n := e.n(t, "SELECT count(DISTINCT labels_hash)::text FROM alert_events WHERE rule_id = $1", id); n != 2 {
				t.Errorf("events of %d instances, want 2", n)
			}
			e.noKeyTwice(t)
		})
	}
}

func hexOf(b [8]byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 16)
	for i, v := range b {
		out[2*i], out[2*i+1] = digits[v>>4], digits[v&15]
	}
	return string(out)
}

// TestMissedRangeLongGap: 100 missed ticks are one grid range, never truncated (T16-037).
func TestMissedRangeLongGap(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			id := e.createRule(t, defaultSpec())
			hook := &fencedHook{}
			a := e.start(t, nodeOpts{fenced: func(d leader.FencedDB) leader.FencedDB { hook.inner = d; return hook }})
			const iv = 30 * time.Second
			T0 := newest(id, iv, base)
			a.waitCommit(id, T0)
			var failing atomic.Bool
			failing.Store(true)
			hook.set(func(int) error {
				if failing.Load() {
					return errors.New("writes failing (test)")
				}
				return nil
			}, false)
			// Each step is 2 s past its tick: past the 1 s retry of a failed commit even when the
			// clock moved before the evaluator handled the failure.
			for _, k := range []int{50, 101} {
				n := hook.calls()
				e.clock.Set(T0.Add(time.Duration(k)*iv + 2*time.Second))
				waitFor(t, 10*time.Second, "a failed write", func() bool { return hook.calls() > n })
			}
			failing.Store(false)
			last := T0.Add(101 * iv)
			e.clock.Set(last.Add(4 * time.Second))
			a.waitCommit(id, last)
			rows := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT missed::text, missed_ranges::text FROM rule_eval_stats WHERE rule_id = $1 AND missed > 0", id)
			if len(rows) != 1 || rows[0][0] != "100" {
				t.Fatalf("stats rows with missed ticks %v, want one with 100", rows)
			}
			got := ranges(t, rows[0][1])
			want := missedJSON{T0.Add(iv).UnixMilli(), T0.Add(100 * iv).UnixMilli(), 100, "notRun"}
			if len(got) != 1 || got[0] != want {
				t.Fatalf("missed_ranges %+v, want [%+v]", got, want)
			}
			for i := range 100 {
				ts := got[0].First + int64(i)*iv.Milliseconds()
				if ts != T0.Add(time.Duration(i+1)*iv).UnixMilli() {
					t.Fatalf("missed tick %d reconstructs to %d", i, ts)
				}
			}
		})
	}
}

// TestLabelsFollowVersionAcrossTakeover: a version that adds, changes and removes rule labels
// relabels the known instance in Postgres, and the new leader after a takeover writes its
// transition and event with those labels (code review r1 #3).
func TestLabelsFollowVersionAcrossTakeover(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			v1 := minuteSpec()
			v1.Labels = map[string]string{"team": "a", "env": "prod"}
			id := e.createRule(t, v1)
			src := &evaltest.FakeSource{Fn: func(_ *eval.Rule, tick time.Time) (eval.Answer, error) {
				v := 1.0
				if !tick.Before(stepTick(id, 2)) {
					v = 0
				}
				return eval.Answer{Series: []eval.Series{series(jobA, v)}}, nil
			}}
			a := e.start(t, nodeOpts{src: src})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			b := e.start(t, nodeOpts{src: src})
			e.stepTo(a, 0, id)
			v2 := v1
			v2.Labels = map[string]string{"team": "b", "sev": "page"}
			e.saveRule(t, id, v2)
			waitFor(t, 5*time.Second, "v2 cached", func() bool { return a.inSnapshot(id, 2) })
			e.stepTo(a, 1, id)
			lh := lhOf(jobA)
			want := `{"job": "a", "sev": "page", "team": "b"}`
			if got := e.q("SELECT labels::text FROM alert_instances WHERE rule_id = $1 AND labels_hash = $2", id, lh[:]); got != want {
				t.Errorf("stored labels after v2 %s, want %s", got, want)
			}
			if got := e.q("SELECT series_labels::text FROM alert_instances WHERE rule_id = $1 AND labels_hash = $2", id, lh[:]); got != `{"job": "a"}` {
				t.Errorf("series labels %s", got)
			}
			a.crash()
			e.clock.Set(at(2))
			waitFor(t, 20*time.Second, "B commits", func() bool { return b.committed(id, stepTick(id, 2)) })
			if got := e.q("SELECT labels::text FROM alert_transitions WHERE rule_id = $1 AND to_state = 'resolved'", id); got != want {
				t.Errorf("transition labels %s, want %s", got, want)
			}
			if got := e.q("SELECT (body->'labels')::text FROM alert_events WHERE rule_id = $1 AND body->>'to' = 'resolved'", id); got != want {
				t.Errorf("event labels %s, want %s", got, want)
			}
		})
	}
}

// quietReader is a reader whose LISTEN never wakes the cache: with a 1 h refresh the snapshot
// keeps a deleted rule, so its ticks run on (#682 §4.4).
type quietReader struct{ eval.Reader }

func (quietReader) ListenRules(ctx context.Context, _, _ chan<- struct{}) error {
	<-ctx.Done()
	return nil
}

// TestRestoreFencesInFlightTick (#682 §4.4, T16 §4.17 Restore): a tick that read the rule's epoch
// before a restore committed writes nothing (mark, instances, transitions, events), whether its
// query was in flight across the delete and the restore (a) or it started while the restore's
// commit was held (b); the rule is reloaded and its next tick is Paused at the new epoch.
func TestRestoreFencesInFlightTick(t *testing.T) {
	for _, mode := range []string{"a", "b"} {
		for _, c := range storetest.Clusters(t) {
			t.Run(mode+"/"+c.Name, func(t *testing.T) {
				e := newIEnv(t, c)
				id := e.createRule(t, minuteSpec())
				uid := e.q("SELECT uid FROM alert_rules WHERE id = $1", id)
				var block atomic.Bool
				src := &evaltest.FakeSource{
					// Firing until tick 1, whose answer would resolve it.
					Fn: func(rr *eval.Rule, tick time.Time) (eval.Answer, error) {
						if !tick.Before(stepTick(id, 1)) {
							return eval.Answer{Series: []eval.Series{series(jobA, -1)}}, nil
						}
						return valueA(rr, tick)
					},
					Hang: func(*eval.Rule) (bool, bool) { return block.Load(), true },
				}
				a := e.start(t, nodeOpts{src: src, refresh: time.Hour, reader: func(r eval.Reader) eval.Reader { return quietReader{r} }})
				e.stepTo(a, 0, id)
				if st, _ := e.instanceState(t, id, lhOf(jobA)); st != "firing" {
					t.Fatalf("tick 0: %s, want firing", st)
				}
				spec := e.q(`SELECT v.spec::text FROM alert_rules r JOIN alert_rule_versions v ON v.rule_id = r.id AND v.version = r.head_version WHERE r.id = $1`, id)
				body, err := ruleyaml.Document(ruleyaml.Doc{UID: uid, Folder: "root", Spec: []byte(spec)})
				if err != nil {
					t.Fatal(err)
				}
				startTick := func() {
					block.Store(true)
					e.clock.Set(at(1))
					waitFor(t, 5*time.Second, "the tick 1 query", func() bool { return src.Live() == 1 })
				}
				restore := func(svc *rules.Service, dry core.RuleImportReport) {
					if _, err := svc.ImportRules(itestCtx(t), e.rc(), body, core.RuleImportRequest{Digest: dry.Digest}); err != nil {
						t.Errorf("restore: %v", err)
					}
				}
				del := func() {
					if err := e.svc.DeleteRule(itestCtx(t), e.rc(), uid, 1); err != nil {
						t.Fatal(err)
					}
				}
				dryRun := func() core.RuleImportReport {
					dry, err := e.svc.ImportRules(itestCtx(t), e.rc(), body, core.RuleImportRequest{DryRun: true})
					if err != nil || len(dry.Items) != 1 || dry.Items[0].Action != core.ImportRestore {
						t.Fatalf("dry run: %+v %v", dry, err)
					}
					return dry
				}
				switch mode {
				case "a": // the tick's query is in flight across the delete and the restore
					startTick()
					del()
					restore(e.svc, dryRun())
				case "b": // the tick starts while the restore's commit is held after its link locks
					del()
					dry := dryRun()
					held, release := make(chan struct{}), make(chan struct{})
					var once sync.Once
					svc := rules.NewWith(e.app, nil, rules.Options{AfterLinkLock: func() { once.Do(func() { close(held); <-release }) }})
					done := make(chan struct{})
					go func() { defer close(done); restore(svc, dry) }()
					<-held
					startTick()
					close(release)
					<-done
				}
				if got := e.q("SELECT paused || '/' || eval_epoch || '/' || (deleted_at IS NULL) FROM alert_rules WHERE id = $1", id); got != "true/1/true" {
					t.Fatalf("after the restore: %s, want true/1/true", got)
				}
				block.Store(false)
				src.Release()
				waitFor(t, 5*time.Second, "the tick 1 query returns", func() bool { return src.Live() == 0 })
				// Tick 1's answer (resolved) is fenced: nothing of it is written. The rule is reloaded
				// and its tick 1 runs again at the new epoch, paused (no query).
				waitFor(t, 10*time.Second, "tick 1 again, paused", func() bool {
					st, _ := e.instanceState(t, id, lhOf(jobA))
					return st == "paused"
				})
				if got := e.q("SELECT (last_eval_at = $2)::text FROM alert_rules WHERE id = $1", id, stepTick(id, 1)); got != "true" {
					t.Errorf("mark after tick 1 again: %s, want tick 1", got)
				}
				e.clock.Set(at(2))
				a.waitCommit(id, stepTick(id, 2))
				if n := e.n(t, "SELECT count(*)::text FROM alert_transitions WHERE rule_id = $1 AND to_state = 'resolved'", id); n != 0 {
					t.Errorf("%d resolved transitions, want 0 (tick 1's stale answer)", n)
				}
				if n := e.n(t, "SELECT count(*)::text FROM alert_events WHERE rule_id = $1 AND body->>'to' = 'resolved'", id); n != 0 {
					t.Errorf("%d resolved events, want 0", n)
				}
				if st, _ := e.instanceState(t, id, lhOf(jobA)); st != "paused" {
					t.Errorf("after the restore: %s, want paused", st)
				}
				if n := src.CallsOf(id); n != 2 {
					t.Errorf("%d queries, want 2 (ticks 0 and 1; paused ticks run none)", n)
				}
				e.noKeyTwice(t)
			})
		}
	}
}
