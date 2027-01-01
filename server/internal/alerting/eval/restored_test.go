package eval_test

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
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

// TestTickAfterResume: a rule's ticks and what they write don't depend on when it was resumed, also when that was between the time a tick was
// due and its read of the rule. Only the pause is settled by the time of the resume, when that is later than the tick.
func TestTickAfterResume(t *testing.T) {
	const iv = 30 * time.Second
	id := uuid.MustParse("11111111-2222-4333-8444-555555555555")
	// run is what ten ticks write, and when each settles the pause, after the time that the first was due.
	run := func(t *testing.T, forDur string, resumed time.Duration) (string, []time.Duration) {
		var wrote string
		var settled []time.Duration
		synctest.Test(t, func(t *testing.T) {
			db := newFakeDB()
			due := grid(id, iv, time.Now().Add(iv))
			time.Sleep(time.Until(due.Add(3 * time.Second)))
			spec := defaultSpec()
			spec.For, spec.NoData = forDur, ptr("alert")
			db.addRule(t, id, spec)
			db.setMark(id, due.Add(-iv))
			if resumed != 0 {
				db.resumed = map[uuid.UUID]time.Time{id: due.Add(resumed)}
			}
			n := 0
			h := newHarness(t, db, &evaltest.FakeSource{Fn: func(r *eval.Rule, at time.Time) (eval.Answer, error) {
				n++
				switch n {
				case 4, 5, 6:
					return eval.Answer{}, nil
				case 7, 8:
					return eval.Answer{}, errors.New("the query failed")
				}
				return valueA(r, at)
			}}, eval.Options{Workers: 1})
			for len(h.commitsOf(id)) < 10 {
				if time.Since(due) > 12*iv {
					t.Fatalf("commits %v", h.commitsOf(id))
				}
				_ = h.pass()
				time.Sleep(500 * time.Millisecond)
			}
			db.mu.Lock()
			defer db.mu.Unlock()
			for _, b := range db.batches {
				b.Marks = slices.Clone(b.Marks)
				for i := range b.Marks {
					settled = append(settled, b.Marks[i].SettleAt.Sub(due))
					b.Marks[i].SettleAt = time.Time{}
				}
				out, err := json.Marshal(b)
				if err != nil {
					t.Fatal(err)
				}
				wrote += string(out) + "\n"
			}
		})
		return wrote, settled
	}
	for _, forDur := range []string{"0", "30s", "1m"} {
		want, ticks := run(t, forDur, 0)
		if len(ticks) != 10 || !strings.Contains(want, `"firing"`) || !strings.Contains(want, `"nodata"`) || !strings.Contains(want, `"error"`) {
			t.Fatalf("for %s: never paused: %v\n%s", forDur, ticks, want)
		}
		for name, resumed := range map[string]time.Duration{"before it was due": -10 * time.Second, "just after": 300 * time.Microsecond, "while it waited": 2 * time.Second,
			"by a clock 10 s ahead": 10 * time.Second} {
			got, settled := run(t, forDur, resumed)
			if got != want {
				t.Errorf("for %s, resumed %s: wrote\n%s\nwant what a rule that was never paused writes\n%s", forDur, name, got, want)
			}
			first := append([]time.Duration{max(resumed, 0)}, ticks[1:]...)
			if !slices.Equal(settled, first) {
				t.Errorf("for %s, resumed %s: settles at %v, want %v", forDur, name, settled, first)
			}
		}
	}
}
