package core

import (
	"context"
	"encoding/json"
	"time"
)

// The alert events (#792, T16-043): one event is one run of one instance in firing, nodata or
// error, read from the transitions as stored. Nothing is said that the stored rows do not prove.

// The states of the event list's filter: a firing event is firing while it runs, resolved when it
// ended by itself and interrupted when anything else ended it, its data being gone (normal) too; nodata and error are the events in
// that state, running or over. Together they are every event, each once.
const (
	EventFiring      = "firing"
	EventResolved    = "resolved"
	EventInterrupted = "interrupted"
	EventNoData      = "nodata"
	EventError       = "error"
)

// EventStates are the filter's states, in the API's order.
var EventStates = []string{EventFiring, EventResolved, EventInterrupted, EventNoData, EventError}

// EventSeverities are the severities the list filters by: an event's own, at its start.
var EventSeverities = []string{"SEV1", "SEV2", "SEV3", "SEV4"}

// EndRuleDeleted is the endedBy of a run cut by its rule's deletion; the others are the state that
// followed.
const EndRuleDeleted = "ruleDeleted"

// EventQuery is GET /alerting/events: the events that overlap [From, To) (To nil: up to now, open).
// Every filter is optional; Fingerprint needs exactly one rule.
type EventQuery struct {
	From        time.Time
	To          *time.Time
	States      []string
	Severities  []string
	Rules       []string
	Labels      []LabelMatcher
	Text        string
	Fingerprint string
	// ReadCheck is asked about every rule, in the page's snapshot, before anything else is read
	// (T16-036); nil lists nothing.
	ReadCheck RuleReadFilter
	Limit     int
	Cursor    string
}

// AlertEvent is one event as the API shows it. At is its address: a time inside the run, the start
// when it is known. StartsBefore is an ended run whose start is past retention: Start is then only
// the latest it can have begun. Silenced is now, or at the end. Labels are redacted, without the
// rule's own.
type AlertEvent struct {
	RuleUID, RuleTitle string
	RuleDeleted        bool
	Instance           string
	At, Start          time.Time
	StartsBefore       bool
	State              string
	End                *time.Time
	EndedBy            string
	Severity           string
	Value, Threshold   *float64
	RuleVersion        int64
	Silenced           bool
	IsPlaceholder      bool
	Labels             map[string]string
	AckedAt            *time.Time
	AckedBy            string
	AckedByName        string // when it is a user's
}

// EventGap is a run of hours in which alerting did not run.
type EventGap struct{ From, To time.Time }

// EventHead is what only the first page carries. HistoryFrom is where the kept history begins and
// GapsKnownFrom where the recorded evaluation hours do, each only when later than the range's start.
// StaleSince is the newest evaluation, only when every rule that should run is overdue. NoRules says
// that there is no such rule. Overdue is the number of rules that should run, of those asked for, that
// were last evaluated before the range's end and too long ago: alerts of theirs may be missing.
type EventHead struct {
	FiringNow     int64
	HistoryFrom   *time.Time
	Gaps          []EventGap
	GapsKnownFrom *time.Time
	StaleSince    *time.Time
	NoRules       bool
	Overdue       int
}

// EventPage is a page of events: those that began in the range, newest first, then those that began
// before it. SearchedTo is set when the page ended on its scan budget: every event that began after
// it was looked at. BeforeCapped says that more events began before the range than are listed.
type EventPage struct {
	Items        []json.RawMessage
	Page         Page
	SearchedTo   *time.Time
	BeforeCapped bool
	Head         *EventHead
}

// EventLookup addresses one event: its rule, its instance's opaque id and a time inside the run, in ms. A
// malformed id names nothing. ReadCheck decides about the rule before anything else is read (nil: not
// readable), AckCheck whether the caller may acknowledge it, BoardCheck which linked boards are named.
type EventLookup struct {
	RuleUID, Instance string
	At                time.Time
	ReadCheck         RuleReadFilter
	AckCheck          func(ctx context.Context, rc *RequestCtx, r RuleAuthzRef) (bool, error)
	BoardCheck        func(ctx context.Context, rc *RequestCtx, uid string) (bool, error)
}

// EventOutOfRetention is an event address before the kept history, which begins at Oldest (404
// history.event.outOfRetention): the same whether there ever was such an event, rule or instance.
type EventOutOfRetention struct{ Oldest time.Time }

func (*EventOutOfRetention) Error() string { return "history: the time is before the kept history" }

// Why an expired notification was never sent: a newer one replaced it, its receiver changed, or it was
// held for a paused rule until its lifetime ended.
const (
	SkippedNewer    = "newer"
	SkippedReceiver = "receiverChanged"
	SkippedPaused   = "rulePaused"
)

// Why people were told of a running alert before this event began, and not again.
const (
	ToldPause   = "pause"
	ToldDamping = "damping"
)

// ToldBefore is the last delivered message about an earlier run that this event goes on from: when it
// was delivered, the start it gave, why nobody was told again, and that run's address.
type ToldBefore struct {
	At, StartsAt time.Time
	Cause        string
	Event        time.Time
}
