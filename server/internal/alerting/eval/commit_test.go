package eval_test

import (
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
