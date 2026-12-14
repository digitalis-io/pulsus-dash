package incidents

import (
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
)

func times(evs []Event) []time.Time {
	out := make([]time.Time, 0, len(evs))
	for _, e := range evs {
		out = append(out, e.At)
	}
	return out
}

func sameTimes(got []Event, want ...time.Time) bool {
	return slices.EqualFunc(got, want, func(e Event, t time.Time) bool { return e.At.Equal(t) })
}

// §4.1: a fresh event at or before the watermark is late; the watermark moves to H − L after a full
// read, else to now − L; the held events at or before it are due.
func TestSettle(t *testing.T) {
	m := mem(1, 1)
	pending := []Event{enter(m, "e1", at(1))}
	fresh := []Event{enter(m, "e1", at(-1)), enter(m, "e1", at(3)), enter(m, "e1", at(4))}

	lt, due, keep, w2, _ := Settle(T0, time.Time{}, pending, fresh, true, at(10), time.Time{})
	if !sameTimes(lt, at(-1)) || !lt[0].Late {
		t.Errorf("full: late %v, want [T0−1m] marked late", times(lt))
	}
	if !w2.Equal(at(2)) || !sameTimes(due, at(1)) || !sameTimes(keep, at(3), at(4)) {
		t.Errorf("full: w2 %v due %v keep %v; want T0+2m, [T0+1m], [T0+3m T0+4m]", w2, times(due), times(keep))
	}

	lt, due, keep, w2, _ = Settle(T0, time.Time{}, pending, fresh, false, at(10), time.Time{})
	if !sameTimes(lt, at(-1)) {
		t.Errorf("not full: late %v, want [T0−1m]", times(lt))
	}
	if !w2.Equal(at(8)) || !sameTimes(due, at(1), at(3), at(4)) || len(keep) != 0 {
		t.Errorf("not full: w2 %v due %v keep %v; want T0+8m, all three, none", w2, times(due), times(keep))
	}
	for _, e := range due {
		if e.Late {
			t.Errorf("due event at %v is marked late", e.At)
		}
	}
}

// Plan r1 #1: a deleted rule's Enters at or after its deletion are dropped, and its Delete is added
// once the watermark reached the deletion.
func TestApplyDeletions(t *testing.T) {
	m := mem(1, 1)
	d := at(30)
	evs := []Event{enter(m, "e1", d.Add(-time.Minute)), enter(m, "e1", d), enter(m, "e1", d.Add(time.Minute))}
	dels := map[uuid.UUID]time.Time{m.Rule: d}

	got := ApplyDeletions(evs, dels, d.Add(time.Minute), time.Time{})
	var enters, deletes []Event
	for _, e := range got {
		switch e.Kind {
		case Enter:
			enters = append(enters, e)
		case Delete:
			deletes = append(deletes, e)
		}
	}
	if !sameTimes(enters, d.Add(-time.Minute)) {
		t.Errorf("w2 ≥ D: enters %v, want [D−1m]", times(enters))
	}
	if len(deletes) != 1 || deletes[0].Member.Rule != m.Rule || !deletes[0].At.Equal(d) {
		t.Errorf("w2 ≥ D: deletes %+v, want Delete{r, D}", deletes)
	}

	got = ApplyDeletions(evs, dels, d.Add(-time.Second), time.Time{})
	if len(got) != 1 || got[0].Kind != Enter || !got[0].At.Equal(d.Add(-time.Minute)) {
		t.Errorf("w2 < D: %v, want only the Enter at D−1m and no Delete", times(got))
	}
}

// TestSettleFrontier (#694, T16 §4.6.1): an event before the persisted frontier f is settled, so a
// fresh one is late; with a new frontier fnew (a read that was not full) f2 = max(f, fnew), and the
// held events before f2 are due though the watermark has not passed them; one at f2 is kept
// (the frontier is exclusive).
func TestSettleFrontier(t *testing.T) {
	m := mem(1, 1)
	s := time.Second
	w, f := T0.Add(-5*time.Minute), T0
	fresh := []Event{enter(m, "e1", T0.Add(-s)), enter(m, "e1", T0), enter(m, "e1", T0.Add(s))}
	lt, due, keep, w2, f2 := Settle(w, f, nil, fresh, false, T0.Add(2*s), T0.Add(s))
	if !sameTimes(lt, T0.Add(-s)) || !lt[0].Late {
		t.Errorf("late %v, want [T0−1s] (before f)", times(lt))
	}
	if !sameTimes(due, T0) || !sameTimes(keep, T0.Add(s)) {
		t.Errorf("due %v keep %v, want [T0] (before f2) and [T0+1s] (not before f2)", times(due), times(keep))
	}
	if !f2.Equal(T0.Add(s)) || !w2.Equal(T0.Add(2*s).Add(-Lateness)) {
		t.Errorf("f2 %v w2 %v, want T0+1s and now − 2 min", f2, w2)
	}
	// A full read, or no new frontier, keeps f.
	if _, _, _, _, f2 = Settle(w, f, nil, fresh, true, T0.Add(2*s), T0.Add(s)); !f2.Equal(f) {
		t.Errorf("full read: f2 %v, want f %v", f2, f)
	}
	if _, _, _, _, f2 = Settle(w, f, nil, nil, false, T0.Add(2*s), time.Time{}); !f2.Equal(f) {
		t.Errorf("no new frontier: f2 %v, want f %v", f2, f)
	}
	// A lower new frontier never lowers it.
	if _, _, _, _, f2 = Settle(w, f, nil, nil, false, T0.Add(2*s), T0.Add(-time.Minute)); !f2.Equal(f) {
		t.Errorf("lower new frontier: f2 %v, want f %v", f2, f)
	}
}

// #693 §4.1: a held stage-1 result (stamped near now) never moves the full read's watermark: a
// backlog's events after it are not late.
func TestSettleFullIgnoresAnalysis(t *testing.T) {
	old := Event{ID: 1, Kind: Enter, Member: mem(1, 1), At: at(0)}
	res := Event{ID: 1, Kind: Analysis, Incident: uuid.UUID{1}, At: at(60)}
	_, _, _, w2, _ := Settle(time.Time{}, time.Time{}, []Event{res}, []Event{old}, true, at(61), time.Time{})
	if !w2.Equal(at(0).Add(-Lateness)) {
		t.Errorf("w2 = %v, want T0 − L (the outbox's newest time only)", w2)
	}
}
