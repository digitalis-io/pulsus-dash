package eval_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
)

var errNoProgress = leader.ErrNoProgress

func valueA(*eval.Rule, time.Time) (eval.Answer, error) {
	return eval.Answer{Series: []eval.Series{series(jobA, 1)}}, nil
}

// addRules adds n default rules whose last evaluated tick is the one before now.
func addRules(t *testing.T, db *fakeDB, n int) []uuid.UUID {
	ids := make([]uuid.UUID, n)
	for i := range ids {
		ids[i] = db.addRule(t, uuid.UUID{}, defaultSpec())
		db.setMark(ids[i], before(ids[i], 30*time.Second, time.Now()))
	}
	return ids
}

// TestQueryDeadline: a query that honours its deadline is a rule-level error; one that ignores it
// is abandoned without holding a worker, and keeps only its own rule out of dispatch (plan #569
// §4.4 step 1).
func TestQueryDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = 30 * time.Second
		db := newFakeDB()
		ids := addRules(t, db, 60)
		// The hung rules share a narrow offset window: they are released after every one's tick 6
		// time and before any tick 7, so tick 6 is the first tick each evaluates after the release.
		for i := 5; i < 17; i++ {
			delete(db.refs, ids[i])
			ids[i] = db.addRule(t, idWithOffset(iv, 5*time.Second), defaultSpec())
			db.setMark(ids[i], before(ids[i], iv, time.Now()))
		}
		kind := map[uuid.UUID]int{} // 1 honours ctx, 2 ignores it, 0 answers
		for i, id := range ids {
			switch {
			case i < 5:
				kind[id] = 1
			case i < 17:
				kind[id] = 2
			}
		}
		var mu sync.Mutex
		released := false
		src := &evaltest.FakeSource{Fn: valueA, Hang: func(r *eval.Rule) (bool, bool) {
			mu.Lock()
			defer mu.Unlock()
			switch kind[r.ID] {
			case 1:
				return true, false
			case 2:
				return !released, true
			}
			return false, false
		}}
		h := newHarness(t, db, src, eval.Options{Workers: 8, QueryTimeout: 2 * time.Second})
		start := time.Now()
		tickOf := func(id uuid.UUID, k int) time.Time { return grid(id, iv, start).Add(time.Duration(k-1) * iv) }
		maxAbandoned := int64(0)
		var lastTick6 time.Time
		for _, id := range ids[5:17] {
			if t6 := tickOf(id, 6); t6.After(lastTick6) {
				lastTick6 = t6
			}
		}
		for !allCommitted(h, ids[17:], tickOf, 5) || !allCommitted(h, ids[:5], tickOf, 5) || !time.Now().After(lastTick6) {
			if time.Since(start) > 6*iv {
				t.Fatal("ticks 1–5 not committed within 6 intervals")
			}
			_ = h.pass()
			maxAbandoned = max(maxAbandoned, h.ev.Abandoned())
			time.Sleep(500 * time.Millisecond)
		}
		if maxAbandoned > 12 {
			t.Errorf("%d abandoned query calls at once, want ≤ 12 (one per hung rule)", maxAbandoned)
		}
		for _, id := range ids[17:] {
			for _, s := range db.statsOf(id) {
				if s.Late || s.Err {
					t.Errorf("healthy rule %s: stat %+v, want on time without error", id, s)
				}
			}
		}
		for _, id := range ids[:5] {
			marks := db.marksOf(id)
			if len(marks) < 5 {
				t.Errorf("rule honouring its deadline: %d marks, want 5", len(marks))
			}
			for _, m := range marks {
				if m.Status != "error" {
					t.Errorf("rule honouring its deadline: mark %+v, want status error", m)
				}
			}
			if _, st, _ := db.instance(id, nil, true); st.State != "error" {
				t.Errorf("rule honouring its deadline: placeholder %s, want error", st.State)
			}
		}
		for _, id := range ids[5:17] {
			if got := h.commitsOf(id); len(got) != 1 || !got[0].Equal(tickOf(id, 1)) {
				t.Errorf("hung rule: commits %v, want tick 1 only", got)
			}
			if m := db.marksOf(id); len(m) != 1 || m[0].Status != "error" {
				t.Errorf("hung rule: marks %+v, want one error", m)
			}
			if src.MaxConcurrent(id) != 1 {
				t.Errorf("hung rule: %d calls at once, want 1", src.MaxConcurrent(id))
			}
		}
		mu.Lock()
		released = true
		mu.Unlock()
		src.Release()
		h.until(2*iv, "tick 6 of the hung rules", func() bool { return allCommitted(h, ids[5:17], tickOf, 6) })
		for _, id := range ids[5:17] {
			stats := db.statsOf(id)
			last := stats[len(stats)-1]
			want := core.MissedRange{First: tickOf(id, 2), Last: tickOf(id, 5), N: 4, Reason: core.MissedQueryRunning}
			if last.Missed == nil || *last.Missed != want {
				t.Errorf("hung rule tick 6: missed %+v, want %+v", last.Missed, want)
			}
		}
	})
}

func allCommitted(h *harness, ids []uuid.UUID, tickOf func(uuid.UUID, int) time.Time, k int) bool {
	for _, id := range ids {
		if !h.committed(id, tickOf(id, k)) {
			return false
		}
	}
	return true
}

// TestDirtyReloadBounded: a dirty rule whose reload blocks times out after 10 s and is retried
// with backoff; it is not dispatched, and every other rule commits every tick (plan #569 §4.3).
func TestDirtyReloadBounded(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = 30 * time.Second
		db := newFakeDB()
		others := addRules(t, db, 3)
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 4})
		h.until(5*time.Second, "load", func() bool { return h.pass() == nil })
		blocked := db.addRule(t, uuid.UUID{}, defaultSpec())
		var mu sync.Mutex
		var attempts []time.Time
		db.instanceHook = func(ctx context.Context, ids []uuid.UUID) error {
			for _, id := range ids {
				if id == blocked {
					mu.Lock()
					attempts = append(attempts, time.Now())
					mu.Unlock()
					<-ctx.Done()
					return ctx.Err()
				}
			}
			return nil
		}
		if err := h.ev.Refresh(h.ctx); err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		n0 := len(h.passErr)
		h.run(3 * iv)
		for _, err := range h.passErr[n0:] {
			if err != nil {
				t.Fatalf("a pass returned %v, want nil (progress)", err)
			}
		}
		if n := len(h.commitsOf(blocked)); n != 0 {
			t.Errorf("the blocked rule committed %d ticks, want 0", n)
		}
		for _, id := range others {
			for k := 1; k <= 3; k++ {
				if at := grid(id, iv, start).Add(time.Duration(k-1) * iv); time.Now().After(at.Add(time.Second)) && !h.committed(id, at) {
					t.Errorf("rule %s: tick %v not committed", id, at)
				}
			}
		}
		mu.Lock()
		defer mu.Unlock()
		if len(attempts) < 3 {
			t.Fatalf("%d reload attempts in 90 s, want retries", len(attempts))
		}
		for i := 1; i < len(attempts); i++ {
			if gap := attempts[i].Sub(attempts[i-1]); gap < 10*time.Second+time.Second {
				t.Errorf("reload attempt %d after %v, want ≥ the 10 s deadline plus the backoff", i, gap)
			}
		}
		if n := h.log.count("alerting_reload_failed"); n == 0 {
			t.Error("no alerting_reload_failed log")
		}
	})
}

// TestReloadOffPass: a reload blocked for 4 intervals never stalls the pass; the other rules commit
// every tick and every pass reports progress; the rule runs its newest due tick once its reload
// finishes (plan #569 r5 #1).
func TestReloadOffPass(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = 30 * time.Second
		db := newFakeDB()
		healthy := addRules(t, db, 20)
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 8})
		h.until(5*time.Second, "load", func() bool { return h.pass() == nil })
		start := time.Now()
		slow := db.addRule(t, uuid.UUID{}, defaultSpec())
		mark := before(slow, iv, start)
		db.setMark(slow, mark)
		var once sync.Once
		db.instanceHook = func(ctx context.Context, ids []uuid.UUID) error {
			for _, id := range ids {
				if id == slow {
					once.Do(func() { time.Sleep(4 * iv) }) // ignores ctx
				}
			}
			return nil
		}
		if err := h.ev.Refresh(h.ctx); err != nil {
			t.Fatal(err)
		}
		progress := []time.Time{}
		for time.Since(start) < 5*iv {
			if h.pass() == nil {
				progress = append(progress, time.Now())
			}
			time.Sleep(500 * time.Millisecond)
		}
		for i := 1; i < len(progress); i++ {
			if gap := progress[i].Sub(progress[i-1]); gap > time.Second {
				t.Fatalf("no progress for %v at %v", gap, progress[i].Sub(start))
			}
		}
		for _, id := range healthy {
			for k := range 4 {
				if at := grid(id, iv, start).Add(time.Duration(k) * iv); !h.committed(id, at) {
					t.Errorf("healthy rule: tick %v not committed", at)
				}
			}
		}
		commits := h.infosOf(slow)
		if len(commits) == 0 {
			t.Fatal("the slow rule never ran")
		}
		if first := commits[0]; first.Started.Before(start.Add(4 * iv)) {
			t.Errorf("the slow rule ran tick %v at %v, before its reload finished", first.Tick, first.Started)
		}
		stats := db.statsOf(slow)
		if len(stats) == 0 || stats[0].Missed == nil || !stats[0].Missed.First.Equal(mark.Add(iv)) || stats[0].Missed.Reason != core.MissedNotRun {
			t.Errorf("the slow rule's first stat %+v: want a notRun range from %v", stats, mark.Add(iv))
		}
	})
}

// TestPassNeverBlocks: queries run off the pass (ADR-0073 §2).
func TestPassNeverBlocks(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		ids := []uuid.UUID{db.addRule(t, uuid.UUID{}, defaultSpec()), db.addRule(t, uuid.UUID{}, defaultSpec()), db.addRule(t, uuid.UUID{}, defaultSpec())}
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA, Delay: 2 * time.Second}, eval.Options{Workers: 4})
		h.run(10 * time.Second)
		for i, d := range h.passDur {
			if d >= 100*time.Millisecond {
				t.Errorf("pass %d took %v, want < 100 ms", i, d)
			}
		}
		for _, id := range ids {
			if len(h.commitsOf(id)) == 0 {
				t.Errorf("rule %s: no commit, want one in a later pass", id)
			}
		}
	})
}

// TestCommitFailureReloads: an ambiguous commit marks the rule dirty; the reload sees the
// committed mark, so the tick is not run again (plan #569 §4.6).
func TestCommitFailureReloads(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		id := db.addRule(t, uuid.UUID{}, defaultSpec())
		db.writeHook = func(n int) (bool, error) {
			if n == 1 {
				return true, errors.New("connection lost after COMMIT")
			}
			return true, nil
		}
		src := &evaltest.FakeSource{Fn: valueA}
		h := newHarness(t, db, src, eval.Options{Workers: 2})
		h.until(5*time.Second, "first write", func() bool { db.mu.Lock(); defer db.mu.Unlock(); return db.nWrites >= 1 })
		T := db.mark(id)
		h.run(10 * time.Second)
		db.mu.Lock()
		reloaded := db.nMarks
		db.mu.Unlock()
		if reloaded == 0 {
			t.Error("the marks were not reloaded after the failed commit")
		}
		if n := src.Calls(id, T); n != 1 {
			t.Errorf("%d calls for tick %v, want 1", n, T)
		}
		n := 0
		for _, m := range db.marksOf(id) {
			if m.At.Equal(T) {
				n++
			}
		}
		if n != 1 {
			t.Errorf("%d batches marked tick %v, want 1", n, T)
		}
	})
}

// TestTermResetsState: a new fence drops all term state; nothing of the old term is committed
// under the new one (T16-006).
func TestTermResetsState(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		id := db.addRule(t, uuid.UUID{}, defaultSpec())
		var mu sync.Mutex
		value := 1.0
		src := &evaltest.FakeSource{Delay: 2 * time.Second, Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
			mu.Lock()
			defer mu.Unlock()
			return eval.Answer{Series: []eval.Series{series(jobA, value)}}, nil
		}}
		h := newHarness(t, db, src, eval.Options{Workers: 2})
		h.until(5*time.Second, "dispatch", func() bool { return src.CallsOf(id) == 1 })
		loads := db.nLoads
		mu.Lock()
		value = 2
		mu.Unlock()
		db.setFence(2)
		h.run(10 * time.Second)
		if db.nLoads == loads {
			t.Error("no new load for the new fence")
		}
		db.mu.Lock()
		defer db.mu.Unlock()
		if len(db.batches) == 0 {
			t.Fatal("no batch")
		}
		for _, b := range db.batches {
			if b.Fencing != 2 {
				t.Errorf("a batch under fence %d, want 2", b.Fencing)
			}
		}
		b := db.batches[0]
		if b.Fencing != 2 || len(b.Upserts) != 1 || b.Upserts[0].LastValue == nil || *b.Upserts[0].LastValue != 2 {
			t.Errorf("batch %+v: want fence 2 and the new term's value 2", b)
		}
	})
}

// TestChunkKeepsRuleTick: a rule tick is never split across transactions (T16-007).
func TestChunkKeepsRuleTick(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		big := db.addRule(t, uuid.UUID{}, defaultSpec())
		small := []uuid.UUID{db.addRule(t, uuid.UUID{}, defaultSpec()), db.addRule(t, uuid.UUID{}, defaultSpec()), db.addRule(t, uuid.UUID{}, defaultSpec())}
		many := make([]eval.Series, 6000)
		for i := range many {
			many[i] = series([]keyhash.Label{{Name: "i", Value: fmt.Sprint(i)}}, 1)
		}
		src := &evaltest.FakeSource{Fn: func(r *eval.Rule, _ time.Time) (eval.Answer, error) {
			if r.ID == big {
				return eval.Answer{Series: many}, nil
			}
			return eval.Answer{Series: []eval.Series{series(jobA, 1)}}, nil
		}}
		h := newHarness(t, db, src, eval.Options{Workers: 8})
		h.until(10*time.Second, "all four", func() bool {
			return len(h.commitsOf(big)) == 1 && len(h.commitsOf(small[0])) == 1 && len(h.commitsOf(small[1])) == 1 && len(h.commitsOf(small[2])) == 1
		})
		db.mu.Lock()
		defer db.mu.Unlock()
		if len(db.writes) != 2 {
			t.Fatalf("%d writes, want 2", len(db.writes))
		}
		for _, w := range db.writes {
			rules := map[uuid.UUID]int{}
			for _, u := range w.Upserts {
				rules[u.Rule]++
			}
			if n, ok := rules[big]; ok && (n != 6000 || len(rules) != 1) {
				t.Errorf("the large rule's write has %d of its rows and %d rules, want 6000 and 1", n, len(rules))
			}
			if _, ok := rules[big]; !ok && len(rules) != 3 {
				t.Errorf("the small rules' write has %d rules, want 3", len(rules))
			}
		}
	})
}

// TestCheckpointSpread: steady instances are checkpointed once in every 5 min, spread over the
// ticks (T11 §4.6).
func TestCheckpointSpread(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = time.Minute
		db := newFakeDB()
		spec := defaultSpec()
		spec.Interval = "1m"
		id := db.addRule(t, uuid.UUID{}, spec)
		db.setMark(id, before(id, iv, time.Now()))
		ss := make([]eval.Series, 600)
		for i := range ss {
			ss[i] = series([]keyhash.Label{{Name: "i", Value: fmt.Sprint(i)}}, 1)
		}
		src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) { return eval.Answer{Series: ss}, nil }}
		h := newHarness(t, db, src, eval.Options{Workers: 2})
		t0 := grid(id, iv, time.Now().Add(time.Millisecond))
		h.until(7*iv, "six ticks", func() bool { return h.committed(id, t0.Add(5*iv)) })
		db.mu.Lock()
		defer db.mu.Unlock()
		per := map[[8]byte]int{}
		total := 0
		for _, b := range db.batches {
			for _, u := range b.Upserts {
				if u.LastEvalAt != nil && u.LastEvalAt.After(t0) {
					per[u.LabelsHash]++
					total++
				}
			}
		}
		if total != 600 || len(per) != 600 {
			t.Fatalf("%d upserts of %d instances over ticks 2–6, want 600 of 600", total, len(per))
		}
		for k, n := range per {
			if n != 1 {
				t.Errorf("instance %x written %d times in 5 ticks, want 1", k, n)
			}
		}
	})
}

// TestFencedReturned: a fenced write ends the term; its results are dropped (T16-006).
func TestFencedReturned(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		id := db.addRule(t, uuid.UUID{}, defaultSpec())
		db.writeHook = func(int) (bool, error) { return false, core.ErrFenced }
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 2})
		var err error
		for range 10 {
			if err = h.pass(); err != nil && !errors.Is(err, errNoProgress) {
				break
			}
			time.Sleep(500 * time.Millisecond)
		}
		if !errors.Is(err, core.ErrFenced) {
			t.Fatalf("pass returned %v, want core.ErrFenced", err)
		}
		if n := len(h.commitsOf(id)); n != 0 {
			t.Errorf("%d commits, want 0", n)
		}
	})
}

// TestRemovalBeforeCommit: a result that finished while its rule was being removed from the
// snapshot is discarded: the pass syncs the snapshot before it commits (code review r1 #2).
func TestRemovalBeforeCommit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		id := db.addRule(t, uuid.UUID{}, defaultSpec())
		src := &evaltest.FakeSource{Fn: valueA, Delay: time.Second}
		h := newHarness(t, db, src, eval.Options{Workers: 2})
		h.until(5*time.Second, "dispatch", func() bool { return src.CallsOf(id) == 1 })
		time.Sleep(2 * time.Second) // the result is done, not yet drained
		db.mu.Lock()
		delete(db.refs, id)
		db.mu.Unlock()
		if err := h.ev.Refresh(h.ctx); err != nil {
			t.Fatal(err)
		}
		h.run(5 * time.Second)
		db.mu.Lock()
		defer db.mu.Unlock()
		if len(db.writes) != 0 {
			t.Errorf("%d writes after the rule left the snapshot, want 0", len(db.writes))
		}
		if len(h.commitsOf(id)) != 0 {
			t.Error("the removed rule's result was committed")
		}
	})
}

// TestEvalHeartbeatTicks (#645 §4.1, T16-018): an organisation with a heartbeat contact point and
// no rules ticks its synthetic rule every 30 s on its own grid, from the newest tick at the term's
// start; a tick runs no query and commits in its own fenced Write (no WriteEvalBatch); a failed
// commit retries the same tick after 1 s (lastDone moves only on a commit); a fenced commit ends
// the term.
func TestEvalHeartbeatTicks(t *testing.T) {
	t.Run("ticks", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			db := newFakeDB()
			db.hbOrgs = []core.OrgID{testOrg}
			db.writeHook = func(n int) (bool, error) {
				if n == 3 {
					return false, errors.New("connection reset")
				}
				return true, nil
			}
			src := &evaltest.FakeSource{Fn: valueA}
			h := newHarness(t, db, src, eval.Options{Workers: 2})
			start := time.Now()
			h.run(2 * time.Minute)
			id, off := core.HeartbeatRuleID(testOrg), core.HeartbeatOffset(testOrg)
			first := time.UnixMilli((start.Add(-off).UnixMilli() / 30000) * 30000).Add(off).UTC()
			hb := db.heartbeats()
			if len(hb) < 4 {
				t.Fatalf("%d heartbeat events in 2 min, want at least 4", len(hb))
			}
			writes := map[int]bool{}
			for i, e := range hb {
				if want := first.Add(time.Duration(i) * 30 * time.Second); !e.tick.Equal(want) {
					t.Errorf("event %d tick %v, want %v", i, e.tick, want)
				}
				if e.fencing != 1 || e.org != testOrg {
					t.Errorf("event %d: fencing %d org %v", i, e.fencing, e.org)
				}
				if writes[e.write] {
					t.Errorf("event %d shares Write %d with another event", i, e.write)
				}
				writes[e.write] = true
			}
			if n := src.Live() + src.MaxLive(); n != 0 {
				t.Errorf("a heartbeat tick ran a query (%d)", n)
			}
			if n := src.CallsOf(id); n != 0 {
				t.Errorf("%d query calls for the heartbeat rule, want 0", n)
			}
			db.mu.Lock()
			evalBatches, all := len(db.writes), slices.Clone(db.hbWrites)
			db.mu.Unlock()
			if evalBatches != 0 {
				t.Errorf("%d WriteEvalBatch calls, want 0", evalBatches)
			}
			var failed *hbEvent
			for i := range all {
				if all[i].write == 3 {
					failed = &all[i]
				}
			}
			if failed == nil {
				t.Fatal("the third Write inserted no heartbeat event")
			}
			var retry *hbEvent
			for i := range all {
				if all[i].write > 3 && (retry == nil || all[i].write < retry.write) {
					retry = &all[i]
				}
			}
			if retry == nil || !retry.tick.Equal(failed.tick) || retry.at.Sub(failed.at) < time.Second {
				t.Errorf("after the failed commit of %v at %v the next insert is %+v, want the same tick at least 1 s later", failed.tick, failed.at, retry)
			}
		})
	})
	t.Run("fenced", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			db := newFakeDB()
			db.hbOrgs = []core.OrgID{testOrg}
			db.writeHook = func(int) (bool, error) { return false, core.ErrFenced }
			h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 2})
			var err error
			for range 80 {
				if err = h.pass(); err != nil && !errors.Is(err, errNoProgress) {
					break
				}
				time.Sleep(500 * time.Millisecond)
			}
			if !errors.Is(err, core.ErrFenced) {
				t.Fatalf("pass returned %v, want core.ErrFenced", err)
			}
			if n := len(db.heartbeats()); n != 0 {
				t.Errorf("%d heartbeat events, want 0", n)
			}
		})
	})
}

// TestProgressFrontier (#694 §3.3): the published frontier of an organisation is the earliest of
// its rules' in-flight and due ticks and the pass time; an idle organisation's is the pass time;
// Wrote marks a pass that committed transition events; nothing is published before the term's
// rules are loaded.
func TestProgressFrontier(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = 30 * time.Second
		orgB := core.OrgID(uuid.MustParse("00000000-0000-0000-0000-0000000000a2"))
		db := newFakeDB()
		db.bindings[orgB] = []core.TenantBinding{{OrgID: orgB, ID: uuid.New(), Slug: "default"}}
		now := time.Now()
		// No rule has another tick while the test runs, which would be due, or in flight, as well.
		newID := func() uuid.UUID {
			for {
				if id := uuid.New(); grid(id, iv, now).Sub(now) > 10*time.Second {
					return id
				}
			}
		}
		// R1 and R2 are due at their newest ticks T1 < T2; R3 and org B's R4 are done.
		var r1, r2 uuid.UUID
		for {
			r1, r2 = newID(), newID()
			if a, b := before(r1, iv, now), before(r2, iv, now); a.Before(b) {
				break
			}
		}
		t1, t2 := before(r1, iv, now), before(r2, iv, now)
		db.addRule(t, r1, defaultSpec())
		db.addRule(t, r2, defaultSpec())
		r3 := db.addRule(t, newID(), defaultSpec())
		r4 := db.addRule(t, newID(), defaultSpec())
		db.setRef(r4, func(r *core.EvalRuleRef) { r.Org = orgB })
		db.setMark(r1, t1.Add(-iv))
		db.setMark(r2, t2.Add(-iv))
		db.setMark(r3, before(r3, iv, now))
		db.setMark(r4, before(r4, iv, now))
		var mu sync.Mutex
		hold := true
		// R1 hangs until released; R2, queued behind it (#737), hangs to its deadline, so it is still
		// in flight after R1 commits.
		src := &evaltest.FakeSource{Fn: valueA, Hang: func(r *eval.Rule) (bool, bool) {
			mu.Lock()
			defer mu.Unlock()
			return (hold && r.ID == r1) || r.ID == r2, r.ID == r1
		}}
		h := newHarness(t, db, src, eval.Options{Workers: 1})
		if _, ok := h.ev.Progress(); ok {
			t.Fatal("progress published before the term's rules are loaded")
		}
		for range 3 {
			_ = h.pass()
			time.Sleep(100 * time.Millisecond)
		}
		p, ok := h.ev.Progress()
		if !ok || p.Token != db.Fence().Token {
			t.Fatalf("progress %+v, %v; want published for token %d", p, ok, db.Fence().Token)
		}
		if a := p.Orgs[testOrg]; !a.Frontier.Equal(t1) || a.Wrote {
			t.Errorf("org A with R1 in flight: %+v, want frontier T1 %v, wrote false", a, t1)
		}
		if b, ok := p.Orgs[orgB]; !ok || !b.Frontier.Equal(p.At) || b.Wrote {
			t.Errorf("idle org B: %+v (%v), want frontier At %v, wrote false", b, ok, p.At)
		}
		mu.Lock()
		hold = false
		mu.Unlock()
		src.Release()
		h.until(5*time.Second, "R1's commit", func() bool { return h.committed(r1, t1) })
		p, _ = h.ev.Progress()
		if a := p.Orgs[testOrg]; !a.Frontier.Equal(t2) || !a.Wrote {
			t.Errorf("org A after R1 committed: %+v, want frontier T2 %v, wrote true", a, t2)
		}
	})
}
