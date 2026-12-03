package eval_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
)

// TestDueTicks: the newest due tick, and the missed range before it (T16-037, ADR-0073 §6).
func TestDueTicks(t *testing.T) {
	iv, off := 30*time.Second, 7*time.Second
	T := time.UnixMilli(1764633600000).Add(off).UTC() // on the grid
	s := func(n int) time.Duration { return time.Duration(n) * time.Second }
	cases := []struct {
		name     string
		lastDone time.Time
		now      time.Time
		due      time.Time
		missed   *core.MissedRange
	}{
		{"not yet", T, T.Add(s(5)), time.Time{}, nil},
		{"next", T, T.Add(s(30)), T.Add(s(30)), nil},
		{"two missed", T, T.Add(s(95)), T.Add(s(90)), &core.MissedRange{First: T.Add(s(30)), Last: T.Add(s(60)), N: 2}},
		{"hundred missed", T, T.Add(s(3030)), T.Add(s(3030)), &core.MissedRange{First: T.Add(s(30)), Last: T.Add(s(3000)), N: 100}},
		{"never evaluated", time.Time{}, T.Add(s(95)), T.Add(s(90)), nil},
		{"off the grid", T.Add(s(1)), T.Add(s(95)), T.Add(s(90)), nil},
	}
	for _, c := range cases {
		due, missed := eval.DueTick(c.now, off, iv, c.lastDone)
		if !due.Equal(c.due) {
			t.Errorf("%s: due %v, want %v", c.name, due, c.due)
		}
		switch {
		case c.missed == nil && missed != nil:
			t.Errorf("%s: missed %+v, want none", c.name, *missed)
		case c.missed != nil && missed == nil:
			t.Errorf("%s: no missed range, want %+v", c.name, *c.missed)
		case c.missed != nil && (!missed.First.Equal(c.missed.First) || !missed.Last.Equal(c.missed.Last) || missed.N != c.missed.N):
			t.Errorf("%s: missed %+v, want %+v", c.name, *missed, *c.missed)
		}
	}
}

// TestOffsetStable: two processes whose local clocks are 5 s apart, with the same Postgres time,
// compute the same offset and the same due ticks (ADR-0073 §7).
func TestOffsetStable(t *testing.T) {
	id := uuid.MustParse("01938a3b-0000-7000-8000-00000000c0de")
	iv := 30 * time.Second
	pg := time.Date(2026, 12, 2, 10, 0, 17, 0, time.UTC)
	clock := func(skew time.Duration) func() time.Time {
		local := pg.Add(skew)
		l := lease.New(nil, core.JobAlertingLeader, uuid.New(), lease.Params{}, lease.Options{Now: func() time.Time { return local }})
		l.Clock().Observe([]lease.Sample{{Sent: local, Received: local, PG: pg}})
		return l.Clock().Now
	}
	a, b := clock(5*time.Second), clock(-5*time.Second)
	offA, offB := eval.OffsetOf(id, iv), eval.OffsetOf(id, iv)
	if offA != offB || offA < 0 || offA >= iv || offA%time.Millisecond != 0 {
		t.Fatalf("offsets %v and %v, want equal whole ms in [0, %v)", offA, offB, iv)
	}
	if offA == 0 {
		t.Errorf("offset 0: the hash spreads rules within the interval")
	}
	last := pg.Add(-time.Hour)
	dueA, _ := eval.DueTick(a(), offA, iv, last)
	dueB, _ := eval.DueTick(b(), offB, iv, last)
	if dueA.IsZero() || !dueA.Equal(dueB) {
		t.Errorf("due ticks %v and %v, want equal and set", dueA, dueB)
	}
}
