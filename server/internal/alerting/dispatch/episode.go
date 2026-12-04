package dispatch

import (
	"encoding/json"

	"fmt"
	"github.com/google/uuid"
	"maps"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Member is a sent identity: a fingerprint (rule id ‖ labels_hash) in one state from one start.
// A state change or a re-fire is a new identity.
type Member struct {
	Key   [24]byte
	State string // firing | nodata | error
	Start time.Time
}

// Episode is one active run of a fingerprint in one state (notify_alerts): never overwritten,
// only ended. Origin is the opening event's visibility stamp.
type Episode struct {
	Member
	Labels  map[string]string
	End     *time.Time
	EventID int64
	Origin  time.Time
}

// Event is an outbox event of a fingerprint: State is the state it is active in ("" when
// inactive), At the transition time (the tick), Visible its visibility stamp.
type Event struct {
	ID      int64
	Key     [24]byte
	State   string
	At      time.Time
	Labels  map[string]string
	Visible time.Time
	Hold    bool // a move to paused (#616): the episodes are held, neither ended nor opened
}

// eventBody is the evaluator's outbox body v1, the fields the dispatcher reads.
type eventBody struct {
	Labels map[string]string `json:"labels"`
	To     string            `json:"to"`
	Flags  alertcore.Flags   `json:"flags"`
	T      string            `json:"t"`
}

// parseEvent reads a transition or flag event of a fingerprint; ok is false for the others
// (heartbeat, meta), which carry none. An event is active in s when it moves to s ∈ {firing,
// nodata, error} without the silenced or maintenance flag. A move to paused is a hold (#616).
func parseEvent(e store.DispatchEvent) (Event, bool, error) {
	if !e.HasRule || (e.Kind != "transition" && e.Kind != "flag") {
		return Event{}, false, nil
	}
	var b eventBody
	if err := json.Unmarshal(e.Body, &b); err != nil {
		return Event{}, false, fmt.Errorf("dispatch: event %d body: %w", e.ID, err)
	}
	at, err := time.Parse(time.RFC3339Nano, b.T)
	if err != nil {
		return Event{}, false, fmt.Errorf("dispatch: event %d time: %w", e.ID, err)
	}
	ev := Event{ID: e.ID, At: at.UTC(), Labels: b.Labels, Visible: e.Visible}
	copy(ev.Key[:16], e.Rule[:])
	copy(ev.Key[16:], e.LabelsHash[:])
	if ev.Labels == nil {
		ev.Labels = map[string]string{}
	}
	switch b.To {
	case string(alertcore.Paused):
		ev.Hold = true
	case stateFiring, stateNoData, stateError:
		if b.Flags&(alertcore.FlagSilenced|alertcore.FlagMaintenance) == 0 {
			ev.State = b.To
		}
	}
	return ev, true, nil
}

func clone(eps []Episode) []Episode {
	out := make([]Episode, len(eps))
	for i, e := range eps {
		out[i] = e
		if e.End != nil {
			end := *e.End
			out[i].End = &end
		}
		out[i].Labels = maps.Clone(e.Labels)
	}
	return out
}

// Fold folds one event into one fingerprint's episodes (in start order) and returns the new list;
// eps is not changed (#601 §4.2). An event no newer than the latest episode's is ignored (a
// replay). With an open latest episode: active in its state updates the labels; active in
// another state ends it at the event's time and opens the new state's; inactive ends it. With
// none, or an ended one: active opens an episode (older ones are untouched); inactive changes
// nothing. A hold (a move to paused) changes nothing but the open episode's event id.
func Fold(eps []Episode, ev Event) []Episode {
	if n := len(eps); n > 0 && ev.ID <= eps[n-1].EventID {
		return eps
	}
	if ev.Hold {
		// A pause neither ends nor opens an episode (#616): an open one stays open, marked with the
		// event, so a resume into the same state is the same identity and is not sent again.
		n := len(eps)
		if n == 0 || eps[n-1].End != nil {
			return eps
		}
		out := clone(eps)
		out[n-1].EventID = ev.ID
		return out
	}
	out := clone(eps)
	n := len(out)
	var last *Episode
	if n > 0 {
		last = &out[n-1]
	}
	open := last != nil && last.End == nil
	at := ev.At
	switch {
	case open && ev.State == last.State:
		last.Labels, last.EventID = maps.Clone(ev.Labels), ev.ID
		return out
	case open && ev.State == "":
		end := maxTime(at, last.Start)
		last.End, last.EventID = &end, ev.ID
		return out
	case open:
		if !at.After(last.Start) { // the same tick: the episode never ran in its first state
			last.State, last.Labels, last.EventID = ev.State, maps.Clone(ev.Labels), ev.ID
			return out
		}
		end := at
		last.End, last.EventID = &end, ev.ID
	case ev.State == "":
		return eps
	case last != nil && !at.After(last.Start):
		// A zero-length ended episode at this tick is replaced by the new one (one row per start).
		*last = Episode{Member: Member{Key: ev.Key, State: ev.State, Start: last.Start}, Labels: maps.Clone(ev.Labels), EventID: ev.ID,
			Origin: last.Origin}
		return out
	case last != nil:
		at = maxTime(at, *last.End)
	}
	return append(out, Episode{Member: Member{Key: ev.Key, State: ev.State, Start: at}, Labels: maps.Clone(ev.Labels), EventID: ev.ID,
		Origin: ev.Visible})
}

func maxTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return b
	}
	return a
}

// activeAt reports whether the episode runs at w: start ≤ w < end.
func (e *Episode) activeAt(w time.Time) bool {
	return !e.Start.After(w) && (e.End == nil || w.Before(*e.End))
}

// Last is the open lineage's latest nflog row (Found false when there is none): the identities it
// sent as firing and when.
type Last struct {
	Found  bool
	Seq    int64
	Firing []Member
	SentAt time.Time
	// Revs are the firing members' recorded notify revisions (n, R3-2), by Member.Bytes; a member
	// without one was written before routing (#575) and reads as the group's notify revision.
	Revs map[[33]byte]int64
}

// Window is a group at its deadline W (#601 §4.4): Active are the episodes running at W;
// Resolved the episodes of the last row's firing identities that no longer run, each with its
// actual end.
type Window struct{ Active, Resolved []Episode }

// WindowAt is the group's window at w.
func WindowAt(eps []Episode, last Last, w time.Time) Window {
	var win Window
	active := map[[33]byte]bool{}
	byID := make(map[[33]byte]*Episode, len(eps))
	for i := range eps {
		e := &eps[i]
		byID[e.Bytes()] = e
		if e.activeAt(w) {
			win.Active = append(win.Active, *e)
			active[e.Bytes()] = true
		}
	}
	for _, m := range last.Firing {
		id := m.Bytes()
		if active[id] {
			continue
		}
		if e, ok := byID[id]; ok {
			win.Resolved = append(win.Resolved, *e)
			continue
		}
		// The sent episode is gone (it never is while its identity is retained): resolve it at w.
		end := w
		win.Resolved = append(win.Resolved, Episode{Member: m, Labels: map[string]string{}, End: &end})
	}
	return win
}

// Decision is a deadline's outcome: whether a row is written, its reason and the payload status.
type Decision struct {
	Send           bool
	Reason, Status string
}

// Decide is the decision table of #601 §4.4, first matching row.
func Decide(last Last, win Window, w time.Time, t Timing, sendResolved bool) Decision {
	firing := Decision{Send: true, Status: "firing"}
	switch {
	case !last.Found && len(win.Active) == 0:
		return Decision{}
	case !last.Found:
		firing.Reason = "first"
		return firing
	}
	sent := make(map[[33]byte]bool, len(last.Firing))
	for _, m := range last.Firing {
		sent[m.Bytes()] = true
	}
	for _, e := range win.Active {
		if !sent[e.Bytes()] {
			firing.Reason = "new_alerts"
			return firing
		}
	}
	switch {
	case len(win.Active) == 0 && len(last.Firing) > 0:
		return Decision{Send: true, Reason: "all_resolved", Status: "resolved"}
	case len(win.Resolved) > 0 && sendResolved:
		firing.Reason = "some_resolved"
		return firing
	case len(win.Active) > 0 && w.Sub(last.SentAt) >= t.RepeatInterval:
		firing.Reason = "repeat"
		return firing
	}
	return Decision{}
}

// RuleState is a contributing rule at a routed deadline (§4.3): its notify revision, whether it
// notifies, and whether the deadline is held for it (a pause span).
type RuleState struct {
	Revision int64
	Notify   bool
	Held     bool
}

// RoutedWindow is a routed group at its deadline: Active the eligible episodes running at W, Held
// the latest row's firing members kept for held rules (H), Resolved the eligible members that
// ended, and Fresh whether an active member's rule changed its notify revision since it was sent.
type RoutedWindow struct {
	Active, Held, Resolved []Episode
	Fresh                  bool
}

// WindowRouted is the routed group's window at w (§4.3 steps 6 to 8).
func WindowRouted(eps []Episode, last Last, w time.Time, rules map[uuid.UUID]RuleState, legacyRev int64) RoutedWindow {
	return RoutedWindow{}
}

// DecideRouted is the routed decision table (§4.3), first matching row.
func DecideRouted(last Last, win RoutedWindow, w time.Time, repeat time.Duration, sendResolved bool) Decision {
	return Decision{}
}
