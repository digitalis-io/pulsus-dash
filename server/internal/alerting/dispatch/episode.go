package dispatch

import (
	"encoding/json"
	"slices"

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
	// MutedBy is what muted the copy when its group was last decided, "silence:<id>" (ADR-0098); it stays until a message
	// tells the alert. "": nothing did.
	MutedBy string
	// UnmutedAt is when a message told the alert after a mute (nil: none did).
	UnmutedAt *time.Time
	// Unseen, of an ended one: nobody saw the alert fine then (unseenOpen, unseenBack, unseenFine); "": somebody did, or it runs.
	Unseen string
}

// What becomes of an alert that ended unseen (T16-003): its data stopped, and it is over here. Where it was told it stays told, and an incident or
// a ticket stays open, until somebody sees it fine.
const (
	unseenOpen = "open" // nothing was seen of it since
	unseenBack = "back" // it fires again, in an episode of its own
	unseenFine = "fine" // it was seen fine since, or its rule was deleted: it is over, though nobody knows since when
	// unseenHold is how long that lasts when nothing else is in the group. Then it is forgotten here, and a person closes what is open.
	unseenHold = alertcore.UnseenHoldMs * time.Millisecond
)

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
	// Unseen, when State is "": nobody saw the alert fine, which was open in this state (T16-003).
	Unseen string
	// Pending: the condition holds, but not for long enough. It opens nothing, and says of no alert that it is fine.
	Pending bool
}

// eventBody is the evaluator's outbox body v1, the fields the dispatcher reads. Actor is set only
// on a human event (an ack or unack, #640).
type eventBody struct {
	Labels map[string]string `json:"labels"`
	To     string            `json:"to"`
	T      string            `json:"t"`
	Actor  json.RawMessage   `json:"actor"`
	Unseen string            `json:"unseen"`
}

// parseEvent reads a transition or flag event of a fingerprint; ok is false for the others
// (heartbeat, meta), which carry none, and for a human event (a body with actor: an ack or unack,
// #640 §4.5), which is decision-neutral and consumed without being folded. An event is active in
// s when it moves to s ∈ {firing, nodata, error}, whatever its flags: a silence is decided with the message and never ends
// an alert (ADR-0098). A move to paused is a hold (#616).
func parseEvent(e store.DispatchEvent) (Event, bool, error) {
	if !e.HasRule || (e.Kind != "transition" && e.Kind != "flag") {
		return Event{}, false, nil
	}
	var b eventBody
	if err := json.Unmarshal(e.Body, &b); err != nil {
		return Event{}, false, fmt.Errorf("dispatch: event %d body: %w", e.ID, err)
	}
	if len(b.Actor) > 0 && string(b.Actor) != "null" {
		return Event{}, false, nil
	}
	at, err := time.Parse(time.RFC3339Nano, b.T)
	if err != nil {
		return Event{}, false, fmt.Errorf("dispatch: event %d time: %w", e.ID, err)
	}
	ev := Event{ID: e.ID, At: at.UTC(), Labels: b.Labels, Visible: e.Visible, Unseen: b.Unseen}
	copy(ev.Key[:16], e.Rule[:])
	copy(ev.Key[16:], e.LabelsHash[:])
	if ev.Labels == nil {
		ev.Labels = map[string]string{}
	}
	switch b.To {
	case string(alertcore.Paused):
		ev.Hold = true
	case stateFiring, stateNoData, stateError:
		ev.State = b.To
	case string(alertcore.Pending):
		ev.Pending = true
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
// nothing. A hold (a move to paused) changes nothing but the open episode's event id. An inactive event
// of an alert that nobody saw fine (Event.Unseen) says so: one that fired ends, and all of its episodes keep the mark unseenOpen until an
// event tells that it is fine (unseenFine), or that it fires again (unseenBack). One that only told of missing data is taken out, with
// the episodes that it followed without a gap: the rule no longer tells of that, so its group has nothing to say of it, and one that is left
// empty closes its lineage (cleanup).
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
	if ev.State == "" && ev.Unseen == stateFiring {
		return leave(eps, ev)
	}
	if n := len(eps); n > 0 && eps[n-1].End == nil && ev.State == "" && ev.Unseen != "" {
		start := eps[n-1].Start
		for eps = eps[:n-1]; len(eps) > 0 && eps[len(eps)-1].End != nil && eps[len(eps)-1].End.Equal(start); eps = eps[:len(eps)-1] {
			start = eps[len(eps)-1].Start
		}
		return eps
	}
	eps = seenAgain(eps, ev)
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

// leave ends the open episode, if there is one, as an end that nobody saw.
func leave(eps []Episode, ev Event) []Episode {
	n := len(eps)
	if n == 0 || eps[n-1].End != nil {
		return eps
	}
	out := clone(eps)
	end := maxTime(ev.At, out[n-1].Start)
	out[n-1].End, out[n-1].EventID = &end, ev.ID
	for i := range out {
		out[i].Unseen = unseenOpen
	}
	return out
}

// seenAgain takes what ev says of an alert that ended unseen into its episodes: it is fine, or it fires again. An Error or NoData says
// neither.
func seenAgain(eps []Episode, ev Event) []Episode {
	if !slices.ContainsFunc(eps, func(e Episode) bool { return e.Unseen != "" }) || (ev.State == "" && ev.Pending) ||
		ev.State == stateNoData || ev.State == stateError {
		return eps
	}
	out := clone(eps)
	for i := range out {
		switch {
		case out[i].Unseen == "":
		case ev.State == "":
			out[i].Unseen = unseenFine
		case out[i].Unseen == unseenOpen:
			out[i].Unseen = unseenBack
		}
	}
	return out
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
	// Carried are the row's members kept as sent while their alert is inhibited (#635 §4.2): sent once, not
	// listed as firing, resolved when the alert ends.
	Carried []Member
}

// Window is a group at its deadline W (#601 §4.4): Active are the episodes running at W;
// Resolved the episodes of the last row's firing identities that no longer run, each with its
// actual end.
type Window struct{ Active, Resolved []Episode }

// Decision is a deadline's outcome: whether a row is written, its reason and the payload status.
type Decision struct {
	Send           bool
	Reason, Status string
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
	// Carried are the latest row's members whose alert still runs, muted by a silence or an inhibition rule: kept as sent (#635
	// §4.2, ADR-0098).
	Carried []Episode
	// Left are those of Carried that ended unseen (T16-003).
	Left []Episode
	// Unmuted are the Active ones that the latest row told and that a silence muted since: they are told again.
	Unmuted []Episode
	Fresh   bool
}

// ruleOf is the rule of a fingerprint (its first 16 bytes).
func ruleOf(k [24]byte) uuid.UUID {
	var u uuid.UUID
	copy(u[:], k[:16])
	return u
}

// WindowRouted is the routed group's window at w (§4.3 steps 6 to 8, N7, R5-2; #635 §4.2). A rule
// missing from rules (gone) counts as notifying and not held. Eligible members are those of
// notifying, non-held rules. An eligible episode running at w that suppressed reports (muted by a silence or an inhibition
// rule) is never Active, H or fresh. Active is the other eligible episodes running at w; a
// latest member (firing or carried) whose recorded notify revision n (legacyRev when it has none)
// differs from its rule's is fresh: it is neither kept, carried nor resolved, and when it is active
// the decision is a first. Carried is the latest members (firing or carried, held ones too) whose
// alert still runs at w, suppressed: kept as sent, not listed as firing. The alert may run on in another
// episode (Firing became NoData) or in another group only (running: its episode at w, wherever it is; nil:
// none is known): a receiver never hears that an alert ended while it runs muted. Held (H) is the latest members of
// held, still-notifying rules whose copy is still in the group, not suppressed, and whose n is the
// rule's revision. Resolved is the eligible, non-fresh latest members that ended, each with
// the end of its alert's last episode in the group. A latest member whose copy left the group (withdrawn)
// is Carried or in none of them. One whose alert ended unseen is Carried, too, and Left, until the alert was seen fine; when the alert goes on in another
// episode here, that one tells it, and it is in none. Unmuted is the Active latest members that are still marked as muted.
func WindowRouted(eps []Episode, last Last, w time.Time, rules map[uuid.UUID]RuleState, legacyRev int64, suppressed func(Episode) bool,
	running func([24]byte) (Episode, bool)) RoutedWindow {
	state := func(k [24]byte) RuleState {
		if rs, ok := rules[ruleOf(k)]; ok {
			return rs
		}
		return RuleState{Notify: true}
	}
	rev := func(m Member) int64 {
		if n, ok := last.Revs[m.Bytes()]; ok {
			return n
		}
		return legacyRev
	}
	quiet := func(e Episode) bool { return suppressed != nil && suppressed(e) }
	latest := latestMembers(last)
	sent := make(map[[33]byte]Member, len(latest))
	for _, m := range latest {
		sent[m.Bytes()] = m
	}
	var win RoutedWindow
	byID := make(map[[33]byte]*Episode, len(eps))
	runs := map[[24]byte]*Episode{}    // by alert, its episode running at w
	later := map[[24]byte]bool{}       // by alert, whether one begins after w
	ended := map[[24]byte]*time.Time{} // by alert, the end of its last episode that ended by w
	for i := range eps {
		e := &eps[i]
		byID[e.Bytes()] = e
		if e.activeAt(w) {
			runs[e.Key] = e
		} else if e.Start.After(w) {
			later[e.Key] = true
		} else if end := ended[e.Key]; e.End != nil && !e.End.After(w) && (end == nil || e.End.After(*end)) {
			ended[e.Key] = e.End
		}
		rs := state(e.Key)
		if !rs.Notify || rs.Held || !e.activeAt(w) {
			continue
		}
		if quiet(*e) {
			continue
		}
		win.Active = append(win.Active, *e)
		if m, ok := sent[e.Bytes()]; ok && rev(m) != rs.Revision {
			win.Fresh = true
		} else if ok && e.MutedBy != "" {
			win.Unmuted = append(win.Unmuted, *e)
		}
	}
	for _, m := range latest {
		e, present := byID[m.Bytes()]
		rs := state(m.Key)
		if !rs.Notify || rev(m) != rs.Revision {
			continue // fresh, or not to be told: neither kept, carried nor resolved
		}
		run := runs[m.Key]
		if run == nil && running != nil {
			if x, ok := running(m.Key); ok {
				run = &x
			}
		}
		switch {
		case run != nil && quiet(*run):
			if !present {
				e = &Episode{Member: m, Labels: run.Labels}
			}
			win.Carried = append(win.Carried, *e)
		case !present: // withdrawn
		case !e.activeAt(w) && (e.Unseen == unseenOpen || e.Unseen == unseenBack) && runs[m.Key] != nil: // it goes on here
		case !e.activeAt(w) && (e.Unseen == unseenOpen || e.Unseen == unseenBack && later[m.Key]):
			win.Carried, win.Left = append(win.Carried, *e), append(win.Left, *e)
		case rs.Held:
			win.Held = append(win.Held, *e)
		case !e.activeAt(w):
			over := *e
			if run == nil {
				over.End = ended[m.Key]
			}
			if e.Unseen == unseenFine {
				over.End = &w // by now it is over
			}
			win.Resolved = append(win.Resolved, over)
		}
	}
	return win
}

// latestMembers are the latest row's firing and carried members, each once.
func latestMembers(last Last) []Member {
	if len(last.Carried) == 0 {
		return last.Firing
	}
	out := slices.Clone(last.Firing)
	seen := make(map[[33]byte]bool, len(out))
	for _, m := range out {
		seen[m.Bytes()] = true
	}
	for _, m := range last.Carried {
		if !seen[m.Bytes()] {
			seen[m.Bytes()] = true
			out = append(out, m)
		}
	}
	return out
}

// DecideRouted is the routed decision table (§4.3, #635 §4.2), first matching row. A latest row
// with empty firing and carried sets (an all_resolved kept open by a held member) reads as no row;
// a carried member counts as sent; an alert that comes out of a mute is told again whatever the repeat interval; all_resolved
// needs Active, H and Carried empty; some_resolved with nothing firing sends status resolved.
func DecideRouted(last Last, win RoutedWindow, w time.Time, repeat time.Duration, sendResolved bool) Decision {
	firing := Decision{Send: true, Status: "firing"}
	noRow := !last.Found || (len(last.Firing) == 0 && len(last.Carried) == 0)
	switch {
	case noRow && len(win.Active) == 0:
		return Decision{}
	case noRow || win.Fresh:
		firing.Reason = "first"
		return firing
	}
	latest := latestMembers(last)
	sent := make(map[[33]byte]bool, len(latest))
	for _, m := range latest {
		sent[m.Bytes()] = true
	}
	for _, e := range win.Active {
		if !sent[e.Bytes()] {
			firing.Reason = "new_alerts"
			return firing
		}
	}
	switch {
	case len(win.Unmuted) > 0:
		firing.Reason = "unmuted"
		return firing
	case len(win.Active) == 0 && len(win.Held) == 0 && len(win.Carried) == 0 && len(win.Resolved) > 0:
		return Decision{Send: true, Reason: "all_resolved", Status: "resolved"}
	case len(win.Resolved) > 0 && sendResolved:
		firing.Reason = "some_resolved"
		if len(win.Active) == 0 && len(win.Held) == 0 {
			firing.Status = "resolved" // only carried members remain firing: nothing is listed as firing
		}
		return firing
	case len(win.Active) > 0 && w.Sub(last.SentAt) >= repeat:
		firing.Reason = "repeat"
		return firing
	}
	return Decision{}
}
