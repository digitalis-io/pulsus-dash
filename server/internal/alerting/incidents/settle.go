package incidents

import (
	"bytes"
	"slices"
	"time"

	"github.com/google/uuid"
)

// Settle splits the held and the newly read events by the watermark w and the frontier f (§4.1,
// #694 §3.3). An event is settled under (w, f) when it is at or before w or strictly before f (the
// evaluator committed every transition event timed before its frontier). A fresh event settled
// under (w, f) is late; the others are held. The new watermark w2 is max(w, H − L) when the read
// was full (H the newest outbox event time: a held stage-1 result, Analysis, is stamped near now
// whatever the backlog, so it never moves H, #693), else max(w, now − L); the new frontier f2 is max(f, fnew)
// when the read was not full and fnew is known (not zero), else f. The held events settled under
// (w2, f2) are due, the rest are kept. late, due and keep are in Less order.
func Settle(w, f time.Time, pending, fresh []Event, full bool, now, fnew time.Time) (late, due, keep []Event, w2, f2 time.Time) {
	held := make([]Event, 0, len(pending)+len(fresh))
	held = append(held, pending...)
	for _, e := range fresh {
		if settled(e.At, w, f) {
			e.Late = true
			late = append(late, e)
			continue
		}
		held = append(held, e)
	}
	w2 = w
	if full {
		var h time.Time
		for _, e := range held {
			if e.Kind != Analysis {
				h = later(h, e.At)
			}
		}
		if !h.IsZero() {
			w2 = later(w, h.Add(-Lateness))
		}
	} else {
		w2 = later(w, now.Add(-Lateness))
	}
	f2 = f
	if !full && !fnew.IsZero() {
		f2 = later(f, fnew)
	}
	for _, e := range held {
		if settled(e.At, w2, f2) {
			due = append(due, e)
		} else {
			keep = append(keep, e)
		}
	}
	SortEvents(late)
	SortEvents(due)
	SortEvents(keep)
	return late, due, keep, w2, f2
}

// settled reports whether an event at t is settled under the watermark w and the frontier f (a
// zero bound settles nothing).
func settled(t, w, f time.Time) bool {
	return (!w.IsZero() && !t.After(w)) || (!f.IsZero() && t.Before(f))
}

// SortEvents sorts evs in Less order.
func SortEvents(evs []Event) {
	slices.SortStableFunc(evs, func(a, b Event) int {
		switch {
		case Less(a, b):
			return -1
		case Less(b, a):
			return 1
		}
		return 0
	})
}

// dropDeleted drops every Enter of a deleted rule at or after its deletion time.
func dropDeleted(evs []Event, dels map[uuid.UUID]time.Time) []Event {
	out := evs[:0:0]
	for _, e := range evs {
		if d, ok := dels[e.Member.Rule]; ok && e.Kind == Enter && !e.At.Before(d) {
			continue
		}
		out = append(out, e)
	}
	return out
}

// ApplyDeletions drops every Enter of a deleted rule r at or after its deletion time D_r, and adds
// Delete{r, D_r} for every rule whose D_r is settled under the watermark w2 and the frontier f2
// (at or before w2, or before f2: a deletion folds in event-time order with the events the
// frontier settles). The order of evs is kept; the Deletes are appended (the caller sorts).
func ApplyDeletions(evs []Event, dels map[uuid.UUID]time.Time, w2, f2 time.Time) []Event {
	out := dropDeleted(evs, dels)
	rules := make([]uuid.UUID, 0, len(dels))
	for r := range dels {
		rules = append(rules, r)
	}
	slices.SortFunc(rules, func(a, b uuid.UUID) int { return bytes.Compare(a[:], b[:]) })
	for _, r := range rules {
		if d := dels[r]; settled(d, w2, f2) {
			out = append(out, Event{Kind: Delete, Member: Member{Rule: r}, At: d})
		}
	}
	return out
}
