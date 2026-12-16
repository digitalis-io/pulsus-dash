package eval_test

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The evaluator's progress marks (ADR-0084) and its queue (#737, T16 §7).

// addDue adds n default rules never evaluated: each is due at once, at its newest tick.
func addDue(t *testing.T, db *fakeDB, n int) []uuid.UUID {
	ids := make([]uuid.UUID, n)
	for i := range ids {
		ids[i] = db.addRule(t, uuid.UUID{}, defaultSpec())
	}
	return ids
}

// batchesOf returns the applied batches under token that mark rule.
func (f *fakeDB) batchesOf(rule uuid.UUID, token int64) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, b := range f.batches {
		if b.Fencing != token {
			continue
		}
		for _, m := range b.Marks {
			if m.Rule == rule {
				n++
			}
		}
	}
	return n
}

// fencings returns the fencing token of every applied batch.
func (f *fakeDB) fencings() []int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []int64
	for _, b := range f.batches {
		out = append(out, b.Fencing)
	}
	return out
}

func (f *fakeDB) nBatches() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.batches)
}

func (f *fakeDB) nHeartbeats() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.hbEvents)
}

// TestProgressMarks (ADR-0084): every committed chunk of ordinary rule ticks marks progress once,
// a heartbeat commit (the heartbeat writer's) never does, and every loaded pass ends with one idle mark when nothing
// due is left undispatched.
func TestProgressMarks(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = 30 * time.Second
		db := newFakeDB()
		db.hbOrgs = []core.OrgID{testOrg}
		// The rules tick at least 5 s from the heartbeat, so some passes commit a heartbeat only.
		hbOff := core.HeartbeatOffset(testOrg)
		for range 3 {
			for {
				id := uuid.New()
				if d := (eval.OffsetOf(id, iv) - hbOff + iv) % iv; d >= 5*time.Second && d <= 25*time.Second {
					db.addRule(t, id, defaultSpec())
					db.setMark(id, before(id, iv, time.Now()))
					break
				}
			}
		}
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 2})
		end := time.Now().Add(130 * time.Second)
		loaded, withChunk, hbOnly, bad := 0, 0, 0, 0
		for time.Now().Before(end) {
			// Over the pass and the wait after it: the heartbeat writer commits on its own (#737).
			m0, c0, hb0 := db.nProgress(), db.nBatches(), db.nHeartbeats()
			err := h.pass()
			time.Sleep(500 * time.Millisecond)
			dm, dc, dhb := db.nProgress()-m0, db.nBatches()-c0, db.nHeartbeats()-hb0
			switch {
			case errors.Is(err, errNoProgress):
				if dm != 0 {
					t.Errorf("a pass before the load marked %d times, want 0", dm)
				}
			case err != nil:
				t.Fatalf("pass: %v", err)
			default:
				loaded++
				if dm != dc+1 && bad < 3 {
					bad++
					t.Errorf("pass with %d chunks and %d heartbeat commits marked %d times, want %d (one per chunk, one idle)", dc, dhb, dm, dc+1)
				}
				if dc > 0 {
					withChunk++
				}
				if dhb > 0 && dc == 0 {
					hbOnly++
				}
			}
		}
		if loaded < 200 || withChunk < 4 || hbOnly < 3 {
			t.Errorf("%d loaded passes, %d with chunks, %d with a heartbeat commit only: the property is vacuous", loaded, withChunk, hbOnly)
		}
	})
}

// TestNoMarkOnCommitFailure (review r1 #1): a failed commit is not progress, and neither is any
// pass until the failed rules commit again; then marks resume.
func TestNoMarkOnCommitFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		var mu sync.Mutex
		failing := true
		db.writeHook = func(int) (bool, error) {
			mu.Lock()
			defer mu.Unlock()
			if failing {
				return false, errors.New("connection reset")
			}
			return true, nil
		}
		addDue(t, db, 3)
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 2})
		h.until(5*time.Second, "the first write", func() bool { db.mu.Lock(); defer db.mu.Unlock(); return db.nWrites > 0 })
		from := time.Now()
		h.run(30 * time.Second)
		if n := len(db.marksIn(from, time.Now())); n != 0 {
			t.Errorf("%d progress marks while every commit failed, want 0", n)
		}
		mu.Lock()
		failing = false
		mu.Unlock()
		from = time.Now()
		h.run(40 * time.Second)
		if n := len(db.marksIn(from, time.Now())); n == 0 {
			t.Error("no progress mark after the commits recovered")
		}
	})
}

// TestNoMarkWhenBlocked (review r1 #1): with every call hung and due ticks left undispatched
// over the queue bound (32 × 1 worker), no pass is idle; once the calls return, marks resume.
func TestNoMarkWhenBlocked(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		addDue(t, db, 40)
		src := &evaltest.FakeSource{Fn: valueA, Hang: func(*eval.Rule) (bool, bool) { return true, true }}
		h := newHarness(t, db, src, eval.Options{Workers: 1})
		start := time.Now()
		h.run(25 * time.Second)
		if n := len(db.marksIn(start, time.Now())); n != 0 {
			t.Errorf("%d progress marks with 8 due ticks undispatched, want 0", n)
		}
		src.Release()
		from := time.Now()
		h.run(10 * time.Second)
		if n := len(db.marksIn(from, time.Now())); n == 0 {
			t.Error("no progress mark after the calls returned")
		}
	})
}

// TestSlowQueriesIdle (ADR-0073 §2): due ticks in flight count as idle, so every loaded pass
// before the first result marks progress once.
func TestSlowQueriesIdle(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		addDue(t, db, 10)
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA, Delay: 20 * time.Second}, eval.Options{Workers: 64})
		loaded := 0
		for db.nBatches() == 0 && loaded < 60 {
			m0 := db.nProgress()
			err := h.pass()
			if db.nBatches() > 0 {
				break
			}
			if err == nil {
				loaded++
				if dm := db.nProgress() - m0; dm != 1 {
					t.Errorf("loaded pass %d with every due tick in flight marked %d times, want 1", loaded, dm)
				}
			}
			time.Sleep(500 * time.Millisecond)
		}
		if loaded < 30 {
			t.Errorf("%d loaded passes before the first result, want at least 30", loaded)
		}
	})
}

// TestDispatchBeyondWorkers (T16 §7): the queue keeps the workers busy between passes, so 200
// rules on 4 workers all commit within 5 s; no tick runs twice, at most 4 calls run at once and no
// pass waits for them.
func TestDispatchBeyondWorkers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		ids := addDue(t, db, 200)
		src := &evaltest.FakeSource{Fn: valueA, Delay: 50 * time.Millisecond}
		h := newHarness(t, db, src, eval.Options{Workers: 4})
		h.run(5 * time.Second)
		for _, id := range ids {
			if len(h.commitsOf(id)) == 0 {
				t.Errorf("rule %s: no commit in 5 s", id)
			}
		}
		type key struct {
			rule uuid.UUID
			tick int64
		}
		seen := map[key]bool{}
		for _, c := range src.CallLog() {
			k := key{c.Rule, c.Tick.UnixMilli()}
			if seen[k] {
				t.Errorf("rule %s tick %v queried twice", c.Rule, c.Tick)
			}
			seen[k] = true
		}
		if n := src.MaxInFlight(); n > 4 {
			t.Errorf("%d calls in flight at once, want ≤ 4", n)
		}
		for i, d := range h.passDur {
			if d >= 100*time.Millisecond {
				t.Errorf("pass %d took %v, want < 100 ms", i, d)
			}
		}
	})
}

// TestQueueBound (T16 §7): at most 32 × Workers ticks are out per term; the rest wait for a
// later pass.
func TestQueueBound(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		addDue(t, db, 300)
		src := &evaltest.FakeSource{Fn: valueA, Hang: func(*eval.Rule) (bool, bool) { return true, true }}
		h := newHarness(t, db, src, eval.Options{Workers: 2})
		if err := h.pass(); !errors.Is(err, errNoProgress) {
			t.Fatalf("first pass: %v, want ErrNoProgress (the load)", err)
		}
		synctest.Wait()
		if err := h.pass(); err != nil {
			t.Fatalf("pass after the load: %v", err)
		}
		synctest.Wait()
		if n := src.Live(); n != 2 {
			t.Errorf("%d calls in flight, want 2 (one per worker)", n)
		}
		src.Release()
		synctest.Wait()
		if n := len(src.CallLog()); n != 64 {
			t.Errorf("%d ticks dispatched by one pass, want 64 (32 × 2 workers; 236 left)", n)
		}
		if err := h.pass(); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if n := len(h.commits); n != 64 {
			t.Errorf("%d commits after the release, want 64", n)
		}
		if err := h.pass(); err != nil {
			t.Fatal(err)
		}
		if n := len(h.commits); n != 128 {
			t.Errorf("%d commits after a second pass, want 128", n)
		}
	})
}

// TestQueuedTickSuperseded (T16-037): a queued tick that a newer one has replaced before a worker
// takes it is dropped unqueried; the rule runs its newest tick next, the dropped one recorded in
// the missed range (notRun).
func TestQueuedTickSuperseded(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = 30 * time.Second
		db := newFakeDB()
		now := time.Now()
		var x, y uuid.UUID
		for {
			// Both ticks at least 5 s from their next, so neither moves before the first dispatch.
			x, y = uuid.New(), uuid.New()
			if a, b := before(x, iv, now), before(y, iv, now); a.Before(b) && a.After(now.Add(-iv+5*time.Second)) {
				break
			}
		}
		tx, ty := before(x, iv, now), before(y, iv, now)
		db.addRule(t, x, defaultSpec())
		db.addRule(t, y, defaultSpec())
		db.setMark(x, tx.Add(-iv))
		db.setMark(y, ty.Add(-iv))
		src := &evaltest.FakeSource{Fn: valueA, Hang: func(r *eval.Rule) (bool, bool) { return r.ID == x, true }}
		h := newHarness(t, db, src, eval.Options{Workers: 1})
		h.until(2*iv, "Y's next tick", func() bool { return h.committed(y, ty.Add(iv)) })
		if n := src.Calls(x, tx); n != 1 {
			t.Errorf("X queried %d times at tX, want 1", n)
		}
		if n := src.Calls(y, ty); n != 0 {
			t.Errorf("Y queried %d times at its superseded tick tY, want 0", n)
		}
		if n := src.Calls(y, ty.Add(iv)); n != 1 {
			t.Errorf("Y queried %d times at tY + 30 s, want 1", n)
		}
		st := db.statsOf(y)
		if len(st) == 0 || st[0].Missed == nil {
			t.Fatalf("Y's stats %+v, want a missed range", st)
		}
		if m := st[0].Missed; !m.First.Equal(ty) || m.N != 1 || m.Reason != core.MissedNotRun {
			t.Errorf("Y's missed range %+v, want First tY %v, N 1, notRun", m, ty)
		}
	})
}

// TestTermChangeQueuedAndBlocked (T16-006, T16-037): at a term change the old term's queued jobs
// never run, its calls are cancelled, and a call that ignores the cancellation does not keep its
// rule from the new term: every rule commits under the new token, each tick called once, and marks
// resume.
func TestTermChangeQueuedAndBlocked(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		ids := addDue(t, db, 20)
		var mu sync.Mutex
		changed := false
		var r0 uuid.UUID // the first rule called: its call ignores the cancellation
		src := &evaltest.FakeSource{Fn: valueA, Hang: func(r *eval.Rule) (bool, bool) {
			mu.Lock()
			defer mu.Unlock()
			if r0 == (uuid.UUID{}) {
				r0 = r.ID
			}
			return !changed, r.ID == r0
		}}
		h := newHarness(t, db, src, eval.Options{Workers: 2})
		h.until(5*time.Second, "two calls in flight", func() bool { return src.Live() == 2 && len(src.CallLog()) == 2 })
		mu.Lock()
		changed = true
		mu.Unlock()
		change := time.Now()
		db.setFence(2)
		h.until(5*time.Second, "every rule under token 2", func() bool {
			for _, id := range ids {
				if db.batchesOf(id, 2) == 0 {
					return false
				}
			}
			return true
		})
		// One token-2 call per rule tick: a rule may tick again within the window, never twice.
		type key struct {
			rule uuid.UUID
			tick int64
		}
		perTick, perRule := map[key]int{}, map[uuid.UUID]int{}
		for _, c := range src.CallLog() {
			if !c.Start.Before(change) {
				perTick[key{c.Rule, c.Tick.UnixMilli()}]++
				perRule[c.Rule]++
			}
		}
		for k, n := range perTick {
			if n != 1 {
				t.Errorf("rule %s tick %d: %d calls after the change, want 1", k.rule, k.tick, n)
			}
		}
		for _, id := range ids {
			if perRule[id] == 0 {
				t.Errorf("rule %s: no call after the change", id)
			}
		}
		if slices.Contains(db.fencings(), 1) {
			t.Errorf("batches under token 1 after the change: %v", db.fencings())
		}
		resumed := false
		for _, m := range db.marksIn(change, time.Now()) {
			resumed = resumed || m.token == 2
		}
		if !resumed {
			t.Error("no progress mark under token 2")
		}
	})
}

// TestNoCallAfterDropTerm (review r3 #4): a query goroutine of the old term that reaches the call
// gate after the term was dropped never calls the source; the rule commits under the new token.
func TestNoCallAfterDropTerm(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		id := addDue(t, db, 1)[0]
		reached, release := make(chan struct{}), make(chan struct{})
		var once sync.Once
		src := &evaltest.FakeSource{Fn: valueA}
		h := newHarness(t, db, src, eval.Options{Workers: 1, TestBeforeCall: func(_ uuid.UUID, token int64) {
			if token == 1 {
				once.Do(func() { close(reached) })
				<-release
			}
		}})
		defer func() {
			select {
			case <-release:
			default:
				close(release)
			}
		}()
		h.until(5*time.Second, "the token-1 goroutine at the gate", func() bool {
			select {
			case <-reached:
				return true
			default:
				return false
			}
		})
		db.setFence(2)
		_ = h.pass() // the term change: dropTerm
		close(release)
		synctest.Wait()
		if n := src.CallsOf(id); n != 0 {
			t.Errorf("%d source calls after the term was dropped, want 0", n)
		}
		h.until(5*time.Second, "the commit under token 2", func() bool { return db.batchesOf(id, 2) > 0 })
		if slices.Contains(db.fencings(), 1) {
			t.Errorf("a batch under token 1: %v", db.fencings())
		}
	})
}

// ctxSource records whether each call's context had ended when it began, then calls next.
type ctxSource struct {
	next eval.QuerySource
	mu   sync.Mutex
	ends []bool
}

func (s *ctxSource) Eval(ctx context.Context, r *eval.Rule, at time.Time) (eval.Answer, error) {
	s.mu.Lock()
	s.ends = append(s.ends, ctx.Err() != nil)
	s.mu.Unlock()
	return s.next.Eval(ctx, r, at)
}

func (s *ctxSource) calls() []bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.ends)
}

// TestCancelledSourceAfterDropTerm (review r4 #4): an old-term call that enters the source after
// the term was dropped gets a cancelled context, so the source answers nothing; nothing of it is
// committed and the rule commits under the new token.
func TestCancelledSourceAfterDropTerm(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		id := addDue(t, db, 1)[0]
		var mu sync.Mutex
		answers := 0
		fake := &evaltest.FakeSource{Fn: func(r *eval.Rule, at time.Time) (eval.Answer, error) {
			mu.Lock()
			answers++
			mu.Unlock()
			return valueA(r, at)
		}}
		src := &ctxSource{next: fake}
		reached, release := make(chan struct{}), make(chan struct{})
		var once sync.Once
		h := newHarness(t, db, nil, eval.Options{Workers: 1, Source: src, TestBeforeSource: func(_ uuid.UUID, token int64) {
			if token == 1 {
				once.Do(func() { close(reached) })
				<-release
			}
		}})
		defer func() {
			select {
			case <-release:
			default:
				close(release)
			}
		}()
		h.until(5*time.Second, "the token-1 call before the source", func() bool {
			select {
			case <-reached:
				return true
			default:
				return false
			}
		})
		db.setFence(2)
		_ = h.pass() // the term change: dropTerm
		close(release)
		synctest.Wait()
		calls := src.calls()
		if len(calls) != 1 || !calls[0] {
			t.Errorf("source calls %v, want one whose context had ended", calls)
		}
		mu.Lock()
		n := answers
		mu.Unlock()
		if n != 0 {
			t.Errorf("%d answers to the old term's call, want 0", n)
		}
		h.until(5*time.Second, "the commit under token 2", func() bool { return db.batchesOf(id, 2) > 0 })
		if slices.Contains(db.fencings(), 1) {
			t.Errorf("a batch under token 1: %v", db.fencings())
		}
	})
}

// TestHeartbeatsDoNotMaskStall (review r2 #1): heartbeat ticks keep committing while the ordinary
// rules make no progress, and never mark it: (a) every ordinary batch fails; (b) every ordinary
// call hangs with 40 rules on one worker.
func TestHeartbeatsDoNotMaskStall(t *testing.T) {
	for _, variant := range []string{"failing", "hung"} {
		t.Run(variant, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				db := newFakeDB()
				for i := range 20 {
					org := core.OrgID(uuid.UUID{0xa0, 15: byte(i + 1)}) //nolint:gosec // < 21
					db.hbOrgs = append(db.hbOrgs, org)
				}
				src := &evaltest.FakeSource{Fn: valueA}
				o := eval.Options{Workers: 2}
				n := 5
				if variant == "failing" {
					db.batchErr = errors.New("batch failed")
				} else {
					src.Hang = func(r *eval.Rule) (bool, bool) { return true, true }
					o.Workers, n = 1, 40
				}
				addDue(t, db, n)
				h := newHarness(t, db, src, o)
				start := time.Now()
				h.run(29 * time.Second)
				from, to := start.Add(2*time.Second), start.Add(29*time.Second)
				hb := 0
				for _, e := range db.heartbeats() {
					if !e.at.Before(from) && e.at.Before(to) {
						hb++
					}
				}
				if hb < 15 {
					t.Errorf("%d heartbeat commits in [2 s, 29 s], want at least 15", hb)
				}
				if m := db.marksIn(from, to); len(m) != 0 {
					t.Errorf("%d progress marks in [2 s, 29 s], want 0", len(m))
				}
			})
		})
	}
}

// TestStepDoesNotPublish (#694): Step commits but publishes nothing; the next Work publishes what
// the Step wrote.
func TestStepDoesNotPublish(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		id := addDue(t, db, 1)[0]
		src := &evaltest.FakeSource{Fn: valueA}
		h := newHarness(t, db, src, eval.Options{Workers: 2})
		h.until(5*time.Second, "the dispatch", func() bool { return src.CallsOf(id) == 1 })
		synctest.Wait()
		before, ok := h.ev.Progress()
		if !ok {
			t.Fatal("no progress published after Work")
		}
		if err := h.ev.StepWith(h.ctx, db); err != nil {
			t.Fatalf("step: %v", err)
		}
		if len(h.commitsOf(id)) != 1 {
			t.Fatalf("Step committed %d ticks, want 1", len(h.commitsOf(id)))
		}
		after, _ := h.ev.Progress()
		if after.At != before.At || after.Orgs[testOrg] != before.Orgs[testOrg] {
			t.Errorf("Step published %+v (was %+v)", after, before)
		}
		time.Sleep(time.Millisecond)
		if err := h.pass(); err != nil {
			t.Fatal(err)
		}
		if p, _ := h.ev.Progress(); !p.Orgs[testOrg].Wrote {
			t.Errorf("the Work after the Step published %+v, want Wrote for the organisation", p.Orgs[testOrg])
		}
	})
}

// TestSlowHeartbeatsKeepMarks (code review r1 #1): many slow heartbeat transactions due at once
// alongside healthy ordinary rules never keep a pass from marking progress for the liveness
// window; the heartbeats left over are committed by later passes, every tick in order.
func TestSlowHeartbeatsKeepMarks(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = 30 * time.Second
		db := newFakeDB()
		db.hbDelay = 500 * time.Millisecond
		for i := range 25 {
			org := core.OrgID(uuid.UUID{0xb0, 15: byte(i + 1)}) //nolint:gosec // < 26
			db.hbOrgs = append(db.hbOrgs, org)
		}
		addRules(t, db, 20)
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 4})
		start := time.Now()
		h.run(95 * time.Second)
		marks := db.marksIn(start, time.Now())
		if len(marks) < 10 {
			t.Fatalf("%d progress marks in 95 s, want many", len(marks))
		}
		gap := marks[0].at.Sub(start)
		for i := 1; i < len(marks); i++ {
			gap = max(gap, marks[i].at.Sub(marks[i-1].at))
		}
		gap = max(gap, time.Since(marks[len(marks)-1].at))
		if gap >= 10*time.Second {
			t.Errorf("largest gap between progress marks %v, want < 10 s (the liveness window)", gap)
		}
		per := map[core.OrgID][]time.Time{}
		for _, e := range db.heartbeats() {
			per[e.org] = append(per[e.org], e.tick)
		}
		for _, org := range db.hbOrgs {
			ticks := per[org]
			if len(ticks) < 3 {
				t.Errorf("org %v: %d heartbeat events in 95 s, want at least 3", org, len(ticks))
				continue
			}
			for i := 1; i < len(ticks); i++ {
				if d := ticks[i].Sub(ticks[i-1]); d != iv {
					t.Errorf("org %v: heartbeat ticks %v then %v, want consecutive 30 s ticks (none dropped)", org, ticks[i-1], ticks[i])
				}
			}
		}
	})
}
