package eval_test

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The heartbeat writer's isolation from the pass and its reconciliation with the snapshot (#737
// code review r4).

// TestHeartbeatLogBlocked (code review r4 #1): a log handler that stalls on the heartbeat-failure
// log while every heartbeat write fails never holds the evaluator: ordinary commits and progress
// marks go on, under 10 s apart. Real time: a goroutine waiting for a mutex is not durably blocked,
// so a synctest bubble could not show the stall.
func TestHeartbeatLogBlocked(t *testing.T) {
	db := newFakeDB()
	org := core.OrgID(uuid.UUID{0xab, 15: 1})
	db.hbOrgs = []core.OrgID{org}
	db.hbFail = map[core.OrgID]bool{org: true}
	ids := addDue(t, db, 3)
	h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 2})
	block := make(chan struct{})
	h.log.mu.Lock()
	h.log.blockMsg, h.log.block = "alerting_heartbeat_commit_failed", block
	h.log.mu.Unlock()
	done := make(chan struct{})
	start := time.Now()
	go func() {
		defer close(done)
		h.run(11 * time.Second)
	}()
	time.Sleep(11 * time.Second)
	end := time.Now()
	close(block)
	<-done
	marks := db.marksIn(start, end)
	gap := time.Duration(0)
	prev := start
	for _, m := range marks {
		gap, prev = max(gap, m.at.Sub(prev)), m.at
	}
	gap = max(gap, end.Sub(prev))
	if len(marks) == 0 || gap >= 10*time.Second {
		t.Errorf("%d progress marks, largest gap %v with the heartbeat-failure log stalled, want < 10 s", len(marks), gap)
	}
	for _, id := range ids {
		if len(h.commitsOf(id)) == 0 {
			t.Errorf("rule %s: no commit with the heartbeat-failure log stalled", id)
		}
	}
}

// hbSetup is a harness with organisation x's heartbeat waiting (four other organisations' 5 s
// writes hold the four slots) or retrying (its writes fail), after the first hand-over.
func hbSetup(t *testing.T, retrying bool) (*harness, *fakeDB, core.OrgID) {
	db := newFakeDB()
	x := core.OrgID(uuid.UUID{0xaf, 15: 9})
	db.hbOrgs = []core.OrgID{x}
	if retrying {
		db.hbFail = map[core.OrgID]bool{x: true}
	} else {
		db.hbDelayOrg = map[core.OrgID]time.Duration{}
		for _, b := range hbOrgs(4, 0xae) {
			db.hbOrgs = append(db.hbOrgs, b)
			db.hbDelayOrg[b] = 5 * time.Second
		}
		// The busy organisations first: x's tick is the newest of the five.
		db.hbDelayOrg[x] = 0
	}
	h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 1})
	return h, db, x
}

// writesOf returns x's heartbeat inserts (applied or not, failed included).
func writesOf(db *fakeDB, x core.OrgID) []hbEvent {
	db.mu.Lock()
	defer db.mu.Unlock()
	var out []hbEvent
	for _, w := range db.hbWrites {
		if w.org == x {
			out = append(out, w)
		}
	}
	return out
}

// setHB sets the heartbeat organisations and refreshes the cache.
func setHB(t *testing.T, h *harness, orgs []core.OrgID) {
	h.db.mu.Lock()
	h.db.hbOrgs = orgs
	h.db.mu.Unlock()
	if err := h.ev.Refresh(h.ctx); err != nil {
		t.Fatal(err)
	}
}

func without(orgs []core.OrgID, x core.OrgID) []core.OrgID {
	var out []core.OrgID
	for _, o := range orgs {
		if o != x {
			out = append(out, o)
		}
	}
	return out
}

// TestHeartbeatRuleRemoved (code review r4 #2): a heartbeat rule removed from the snapshot while
// its tick waits or retries gets nothing more written.
func TestHeartbeatRuleRemoved(t *testing.T) {
	for _, retrying := range []bool{false, true} {
		name := map[bool]string{false: "pending", true: "retrying"}[retrying]
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h, db, x := hbSetup(t, retrying)
				all := append([]core.OrgID(nil), db.hbOrgs...)
				_ = h.pass()
				synctest.Wait()
				_ = h.pass() // the ticks are handed over
				time.Sleep(1500 * time.Millisecond)
				before := len(writesOf(db, x))
				if retrying && before == 0 {
					t.Fatal("x's write did not run (and fail) before the removal")
				}
				if !retrying && before != 0 {
					t.Fatalf("x's tick was written (%d) before the removal; want it waiting", before)
				}
				setHB(t, h, without(all, x))
				_ = h.pass() // the snapshot without x
				h.run(20 * time.Second)
				if n := len(writesOf(db, x)); n != before {
					t.Errorf("%d heartbeat writes for x after its removal, want none", n-before)
				}
			})
		})
	}
}

// TestHeartbeatRuleReadded (code review r4 #2): a heartbeat rule removed and added back a grid
// tick later starts afresh: its old waiting or retrying tick is never written after the removal,
// and the rule writes its new tick.
func TestHeartbeatRuleReadded(t *testing.T) {
	for _, retrying := range []bool{false, true} {
		name := map[bool]string{false: "pending", true: "retrying"}[retrying]
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h, db, x := hbSetup(t, retrying)
				all := append([]core.OrgID(nil), db.hbOrgs...)
				_ = h.pass()
				synctest.Wait()
				handed := time.Now()
				_ = h.pass()
				off := core.HeartbeatOffset(x)
				oldTick := time.UnixMilli((handed.Add(-off).UnixMilli() / 30000) * 30000).Add(off).UTC()
				time.Sleep(1500 * time.Millisecond)
				removed := time.Now()
				setHB(t, h, without(all, x))
				_ = h.pass()
				h.run(31 * time.Second) // past x's next grid tick
				db.mu.Lock()
				delete(db.hbFail, x)
				db.mu.Unlock()
				setHB(t, h, all)
				h.run(30 * time.Second)
				newer := false
				for _, w := range writesOf(db, x) {
					if !w.at.Before(removed) && w.tick.Equal(oldTick) {
						t.Errorf("x's old tick %v written at %v, after its removal", oldTick, w.at.Sub(removed))
					}
					newer = newer || w.tick.After(oldTick)
				}
				if !newer {
					t.Error("x wrote no newer tick after it was added back")
				}
			})
		})
	}
}

// TestHeartbeatGenerationOutcomeDropped (code review r4 #2): a write in flight when its rule
// leaves the snapshot and comes back (a new generation) may commit, but its outcome is not
// applied: no OnCommit, and the new generation does not take its tick as done.
func TestHeartbeatGenerationOutcomeDropped(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		x := core.OrgID(uuid.UUID{0xaf, 15: 7})
		db.hbOrgs = []core.OrgID{x}
		db.hbDelay = 10 * time.Second
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 1})
		_ = h.pass()
		synctest.Wait()
		_ = h.pass() // the tick is handed over; its write takes 10 s
		time.Sleep(time.Second)
		setHB(t, h, nil)
		_ = h.pass() // the rule leaves
		setHB(t, h, []core.OrgID{x})
		_ = h.pass() // and comes back: a new generation
		time.Sleep(10 * time.Second)
		synctest.Wait()
		_ = h.pass() // the old write's outcome is drained
		id := core.HeartbeatRuleID(x)
		if c := h.infosOf(id); len(c) != 0 {
			t.Errorf("OnCommit for the old generation's write: %+v, want none", c)
		}
	})
}

// TestHeartbeatRetryLogBlocked (code review r5 #1): with the failure log stalled for good, a failed
// heartbeat write is still retried about 1 s later, and the retry commits once the writes succeed.
func TestHeartbeatRetryLogBlocked(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		x := core.OrgID(uuid.UUID{0xac, 15: 1})
		db.hbOrgs = []core.OrgID{x}
		db.hbFail = map[core.OrgID]bool{x: true}
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 1})
		block := make(chan struct{})
		defer close(block)
		h.log.mu.Lock()
		h.log.blockMsg, h.log.block = "alerting_heartbeat_commit_failed", block
		h.log.mu.Unlock()
		h.until(5*time.Second, "the first (failing) write", func() bool { return len(writesOf(db, x)) > 0 })
		first := writesOf(db, x)[0].at
		db.mu.Lock()
		delete(db.hbFail, x)
		db.mu.Unlock()
		time.Sleep(3 * time.Second) // no pass: only the writer's own retry can write
		w := writesOf(db, x)
		if len(w) < 2 {
			t.Fatalf("%d writes 3 s after a failure with the failure log stalled, want the retry", len(w))
		}
		if d := w[1].at.Sub(first); d < time.Second || d > 1500*time.Millisecond {
			t.Errorf("retry %v after the failure, want about 1 s", d)
		}
		if len(db.heartbeats()) == 0 {
			t.Error("the retry did not commit")
		}
	})
}

// TestHeartbeatGoroutinesBounded (code review r5 #1): over repeated failures, the failure log
// stalled for good, and three term changes, the writers' goroutines stay bounded: the writes in
// flight within the in-flight limit, the old terms' writes gone, and one failure logger in all
// (the evaluator's, whatever the terms; code review r6 #1).
func TestHeartbeatGoroutinesBounded(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		db := newFakeDB()
		db.hbOrgs = hbOrgs(8, 0xad)
		db.hbFail = map[core.OrgID]bool{}
		for _, o := range db.hbOrgs {
			db.hbFail[o] = true
		}
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 1})
		block := make(chan struct{})
		defer close(block)
		h.log.mu.Lock()
		h.log.blockMsg, h.log.block = "alerting_heartbeat_commit_failed", block
		h.log.mu.Unlock()
		const limit = 4 // max(Workers, 4)
		for tok := int64(2); tok <= 5; tok++ {
			h.run(20 * time.Second)
			synctest.Wait()
			writes, loggers := h.ev.HeartbeatGoroutines()
			if writes > limit || loggers > 1 {
				t.Errorf("term %d: %d write and %d logger goroutines, want at most %d and 1", tok-1, writes, loggers, limit)
			}
			db.setFence(tok)
		}
		h.run(20 * time.Second)
		synctest.Wait()
		if writes, loggers := h.ev.HeartbeatGoroutines(); writes > limit || loggers > 1 {
			t.Errorf("after four term changes: %d write and %d logger goroutines, want at most %d and 1", writes, loggers, limit)
		}
		if n := len(db.hbWrites); n < 40 {
			t.Errorf("%d heartbeat writes over 100 s of failures, want them retried (at least 40)", n)
		}
	})
}
