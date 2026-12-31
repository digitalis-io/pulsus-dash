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

// TestFirstTickAfterRestore (T16 §4.17): the first tick of a rule that was brought back, paused or not, is never of a time before
// that, to the microsecond, and has missed nothing. While the evaluator's clock is behind the database's it waits: nothing is asked, and
// neither the organisation's frontier nor the leader's lease waits with it.
func TestFirstTickAfterRestore(t *testing.T) {
	const iv = 30 * time.Second
	for name, tc := range map[string]struct {
		ahead  time.Duration // of the evaluator's clock: when the rule was back
		paused bool
	}{
		"just now":                      {ahead: -700 * time.Microsecond},
		"a while ago":                   {ahead: -10*time.Second - 300*time.Microsecond},
		"less than a millisecond ahead": {ahead: 300 * time.Microsecond},
		"clock 40 s behind":             {ahead: 40*time.Second + 300*time.Microsecond},
		"clock behind, paused":          {ahead: 40*time.Second + 300*time.Microsecond, paused: true},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				db := newFakeDB()
				start := time.Now()
				// The rule's ticks are 14 to 16 s from now, and so as far from when it is back.
				id := uuid.New()
				for d := grid(id, iv, start).Sub(start); d < 14*time.Second || d > 16*time.Second; d = grid(id, iv, start).Sub(start) {
					id = uuid.New()
				}
				db.addRule(t, id, defaultSpec())
				db.setRef(id, func(r *core.EvalRuleRef) { r.Paused = tc.paused })
				db.setMark(id, before(id, iv, start).Add(-20*iv))
				back := start.Add(tc.ahead)
				db.back = map[uuid.UUID]time.Time{id: back}
				src := &evaltest.FakeSource{Fn: valueA}
				h := newHarness(t, db, src, eval.Options{Workers: 1})
				for len(h.commitsOf(id)) == 0 {
					if time.Since(start) > time.Minute {
						t.Fatal("no tick")
					}
					marks := db.nProgress()
					err := h.pass()
					if waits := time.Until(back) > 0; waits && time.Since(start) >= time.Second {
						if n := src.CallsOf(id); n != 0 {
							t.Fatalf("%d queries before the rule was back", n)
						}
						if p, ok := h.ev.Progress(); err != nil || !ok || !p.Orgs[testOrg].Frontier.Equal(p.At) || db.nProgress() == marks {
							t.Fatalf("a pass while the rule waits: %v, %+v, %d marks more; want the frontier at the pass and a mark", err, p, db.nProgress()-marks)
						}
					}
					time.Sleep(500 * time.Millisecond)
				}
				want := back.Truncate(time.Millisecond).Add(time.Millisecond)
				if got := h.commitsOf(id)[0]; !got.Equal(want) {
					t.Errorf("the first tick is %v after the rule was back, want %v", got.Sub(back), want.Sub(back))
				}
				db.mu.Lock()
				defer db.mu.Unlock()
				for _, b := range db.batches {
					for _, s := range b.Stats {
						if s.Missed != nil {
							t.Errorf("missed ticks %+v", s.Missed)
						}
					}
				}
			})
		})
	}
}

// TestTickAfterResume: a tick that was due before its rule was resumed, and reads the rule after that, is of the time just after the resume, so
// that it settles the pause; one that was due after it stays on the rule's grid. With a clock behind the database's the tick waits.
func TestTickAfterResume(t *testing.T) {
	const iv = 30 * time.Second
	for name, tc := range map[string]struct {
		resumed time.Duration // after the tick is due
		moved   bool
	}{
		"before it was due":  {resumed: -10 * time.Second},
		"just after":         {resumed: 300 * time.Microsecond, moved: true},
		"while it waited":    {resumed: 2 * time.Second, moved: true},
		"clock 10 s behind":  {resumed: 10 * time.Second, moved: true},
		"never, or long ago": {resumed: -240 * time.Hour},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				db := newFakeDB()
				id := uuid.New()
				due := before(id, iv, time.Now())
				time.Sleep(time.Until(due.Add(iv + 3*time.Second)))
				due = due.Add(iv)
				db.addRule(t, id, defaultSpec())
				db.setMark(id, due.Add(-iv))
				back := due.Add(tc.resumed)
				db.resumed = map[uuid.UUID]time.Time{id: back}
				src := &evaltest.FakeSource{Fn: valueA}
				h := newHarness(t, db, src, eval.Options{Workers: 1})
				for len(h.commitsOf(id)) < 2 {
					if time.Since(due) > 2*iv {
						t.Fatalf("commits %v", h.commitsOf(id))
					}
					_ = h.pass()
					if n := src.CallsOf(id); n != 0 && time.Until(back) > 0 {
						t.Fatalf("%d queries before the resume", n)
					}
					time.Sleep(500 * time.Millisecond)
				}
				want := due
				if tc.moved {
					want = back.Add(time.Millisecond - 1).Truncate(time.Millisecond)
				}
				if got := h.commitsOf(id); !got[0].Equal(want) || !got[1].Equal(due.Add(iv)) {
					t.Errorf("ticks %v and %v after the due one, want %v and %v", got[0].Sub(due), got[1].Sub(due), want.Sub(due), iv)
				}
			})
		})
	}
}
