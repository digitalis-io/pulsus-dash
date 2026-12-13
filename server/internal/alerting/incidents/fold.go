// Package incidents groups alerts into incidents (#678, T16 §4.6, AI-039) and reads them back as
// the backtest's incident history (T16 §4.5 step 3, ALR-011).
//
// The grouper is a leader step after the evaluator: it reads the evaluator's transition events from
// the alert_events outbox, holds them until a watermark passes them, and folds them in event-time
// order into the incidents and incident_alerts tables, all in one fenced transaction per
// organisation. Settle and Fold are pure: the order of arrival and the batch boundaries do not
// change the result (prop:incident-fold-batching).
package incidents

import (
	"bytes"
	"math"
	"time"

	"github.com/google/uuid"
)

const (
	// Lateness is L, how long an event may arrive after its event time and still be folded in order.
	Lateness = 2 * time.Minute
	// JoinScore is the least score that joins an incident (T16 §4.6).
	JoinScore = 0.45
	// activityWindow bounds the candidates (last activity) and a resolved incident's re-entry.
	activityWindow = 15 * time.Minute
	// onsetWindow is the time term's margin around an incident's onsets.
	onsetWindow = 10 * time.Minute
)

// Member is one alert: a rule's instance by its labels hash.
type Member struct {
	Rule uuid.UUID
	Hash [8]byte
}

// Kind is an event's kind. At equal times they fold in this order: Cut < Delete < Leave < Enter.
type Kind int8

const (
	// Cut ends every open incident at its time (recovery only, §4.4).
	Cut Kind = iota
	// Delete is a rule's deletion: every active member of the rule leaves.
	Delete
	// Leave is an alert leaving its active state.
	Leave
	// Enter is an alert entering Firing (or Pending at SEV1 or SEV2).
	Enter
)

// Event is one fold input. A Delete names its rule only (Member.Rule); a Cut names nothing. Late is
// an event at or before the committed watermark; Fresh is a recovery Enter.
type Event struct {
	ID        int64
	Kind      Kind
	Member    Member
	Severity  string
	Entity    string
	At        time.Time
	Late      bool
	Fresh     bool
	Title     string
	OwnerTeam *uuid.UUID
}

// Status is an incident's status.
type Status int8

const (
	// Open is an incident with at least one active member.
	Open Status = iota
	// Resolved is an incident whose members all left.
	Resolved
)

// Incident mirrors an incidents row (Number 0 until written) with its members.
type Incident struct {
	ID             uuid.UUID
	Number         int64
	Title          string
	Severity       string
	Status         Status
	OwnerTeam      *uuid.UUID
	OpenedAt       time.Time
	LastOnsetAt    time.Time
	LastActivityAt time.Time
	ResolvedAt     *time.Time
	Members        map[Member]*MemberState
	Dirty          bool
	// fresh marks an incident opened by a Fresh Enter in this fold.
	fresh bool
}

// MemberState mirrors an incident_alerts row.
type MemberState struct {
	Entity      string
	JoinedAt    time.Time
	LastEnterAt time.Time
	Active      bool
	LeftAt      *time.Time
	Sticky      bool
	Dirty       bool
}

// State is the incidents a fold may touch, loaded in number order; the ones it opens are appended.
type State struct {
	Incidents []*Incident
}

// Classify maps a transition's target state to an event kind (§4.2): firing, or pending at SEV1 or
// SEV2, enters; normal, resolved and paused leave; anything else is ignored (false).
func Classify(to, severity string) (Kind, bool) {
	return 0, false
}

// Less orders events by (At, Kind, Rule, Hash, ID).
func Less(a, b Event) bool {
	if !a.At.Equal(b.At) {
		return a.At.Before(b.At)
	}
	if a.Kind != b.Kind {
		return a.Kind < b.Kind
	}
	if c := bytes.Compare(a.Member.Rule[:], b.Member.Rule[:]); c != 0 {
		return c < 0
	}
	if c := bytes.Compare(a.Member.Hash[:], b.Member.Hash[:]); c != 0 {
		return c < 0
	}
	return a.ID < b.ID
}

// Hops is the topology seam: the hops from entity e to the nearest of ents, -1 when there is no
// path within 3.
type Hops func(e string, ents []string) int

// SameEntity is the Hops of this release: 0 when e is not empty and one of ents, else -1.
func SameEntity(e string, ents []string) int {
	return -1
}

// Score is T16 §4.6's score: 0.5·[origin] + 0.3·e^(−hops) (0 when hops < 0) + 0.2·[within].
func Score(origin bool, hops int, within bool) float64 {
	_ = math.Exp
	return 0
}

// Fold applies evs in the given order (the late ones, then the due ones) to s.
func Fold(s *State, evs []Event, hops Hops, newID func() uuid.UUID) {}
