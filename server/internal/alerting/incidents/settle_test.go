package incidents

import (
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
	if len(got) != len(want) {
		return false
	}
	for i, e := range got {
		if !e.At.Equal(want[i]) {
			return false
		}
	}
	return true
}

// §4.1: a fresh event at or before the watermark is late; the watermark moves to H − L after a full
// read, else to now − L; the held events at or before it are due.
func TestSettle(t *testing.T) {
	m := mem(1, 1)
	pending := []Event{enter(m, "e1", at(1))}
	fresh := []Event{enter(m, "e1", at(-1)), enter(m, "e1", at(3)), enter(m, "e1", at(4))}

	lt, due, keep, w2 := Settle(T0, pending, fresh, true, at(10))
	if !sameTimes(lt, at(-1)) || !lt[0].Late {
		t.Errorf("full: late %v, want [T0−1m] marked late", times(lt))
	}
	if !w2.Equal(at(2)) || !sameTimes(due, at(1)) || !sameTimes(keep, at(3), at(4)) {
		t.Errorf("full: w2 %v due %v keep %v; want T0+2m, [T0+1m], [T0+3m T0+4m]", w2, times(due), times(keep))
	}

	lt, due, keep, w2 = Settle(T0, pending, fresh, false, at(10))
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

	got := ApplyDeletions(evs, dels, d.Add(time.Minute))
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

	got = ApplyDeletions(evs, dels, d.Add(-time.Second))
	if len(got) != 1 || got[0].Kind != Enter || !got[0].At.Equal(d.Add(-time.Minute)) {
		t.Errorf("w2 < D: %v, want only the Enter at D−1m and no Delete", times(got))
	}
}
