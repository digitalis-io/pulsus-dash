package eval_test

import (
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
)

// TestReplayHours (#666 §4.1): the commit records the hour of its moved marks once per term, so
// two commits in one hour write it once and the next hour once more.
func TestReplayHours(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = 30 * time.Minute
		db := newFakeDB()
		spec := defaultSpec()
		spec.Interval = "30m"
		id := db.addRule(t, uuid.UUID{}, spec)
		db.setMark(id, before(id, iv, time.Now()))
		h := newHarness(t, db, &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
			return eval.Answer{Series: []eval.Series{series(jobA, 1)}}, nil
		}}, eval.Options{Workers: 2})
		// The first tick of an hour, so that the next lands in the same hour.
		t0 := grid(id, iv, time.Now().Add(time.Millisecond))
		if t0.Add(iv).Truncate(time.Hour) != t0.Truncate(time.Hour) {
			t0 = t0.Add(iv)
		}
		for i := range 3 {
			h.tickAt(id, t0.Add(time.Duration(i)*iv))
		}
		db.mu.Lock()
		defer db.mu.Unlock()
		h0 := t0.UTC().Truncate(time.Hour)
		want := []time.Time{h0, h0.Add(time.Hour)}
		if len(db.hours) != 2 || !db.hours[0].Equal(want[0]) || !db.hours[1].Equal(want[1]) {
			t.Errorf("recorded hours %v, want %v once each", db.hours, want)
		}
	})
}

// TestCommitFailsPastNextTick: a write that fails only when the next tick is due already holds the
// rule back for the 1 s retry from then, and no longer: the next tick runs, late, and the one whose
// write failed is missed (T16-011, T16-037).
func TestCommitFailsPastNextTick(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const iv = 30 * time.Second
		db := newFakeDB()
		id := db.addRule(t, uuid.UUID{}, defaultSpec())
		T1 := grid(id, iv, time.Now().Add(time.Second))
		db.setMark(id, T1.Add(-iv))
		var failed time.Time
		db.writeHook = func(n int) (bool, error) {
			if n > 1 {
				return true, nil
			}
			time.Sleep(iv + time.Second) // the clock goes past T2 while the write is under way
			failed = time.Now()
			return false, errors.New("connection lost")
		}
		h := newHarness(t, db, &evaltest.FakeSource{Fn: valueA}, eval.Options{Workers: 2})
		time.Sleep(time.Until(T1))
		T2 := T1.Add(iv)
		h.until(time.Minute, "T2's commit", func() bool { return h.committed(id, T2) })
		got := h.infosOf(id)
		if len(got) != 1 || got[0].Started.Before(failed.Add(time.Second)) || got[0].Started.After(failed.Add(2*time.Second)) {
			t.Errorf("commits %+v, want one of %v started 1 to 2 s after the failure at %v", got, T2, failed)
		}
		st := db.statsOf(id)
		if len(st) != 1 || st[0].Missed == nil || st[0].Missed.N != 1 || !st[0].Missed.First.Equal(T1) {
			t.Errorf("stats %+v, want T1 alone missed", st)
		}
	})
}
