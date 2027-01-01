package core

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
)

// The alert state and history read API (#576 part A, T16 §5.1): current instance state, the
// transition history and the per-alert notification history, read over the evaluator's tables and
// the two derived tables of migration alert_history. Every value a user controls (label and
// annotation keys and values, the rule title, the contact point name, an attempt's reason) is
// redacted for display (T16-019); instance ids and cursors are opaque under the organisation's
// instance key.

// The instance states (T16 Table 3.2) as the API names them.
const (
	StateNormal   = "normal"
	StatePending  = "pending"
	StateFiring   = "firing"
	StateResolved = "resolved"
	StateNoData   = "nodata"
	StateNoLines  = "nolines" // of a rule alone
	StateError    = "error"
	StatePaused   = "paused"
)

// InstanceStates are the seven instance states, in the API's order.
var InstanceStates = []string{StateNormal, StatePending, StateFiring, StateResolved, StateNoData, StateError, StatePaused}

// InstanceFlags are the names of the alert_instances.flags bits 0 to 4.
var InstanceFlags = []string{"acked", "silenced", "maintenance", "flapping", "stale"}

// HistoryKind selects the transition rows of a history page.
type HistoryKind string

// The history kinds: state rows, flag rows, or both.
const (
	HistoryAll   HistoryKind = "all"
	HistoryState HistoryKind = "state"
	HistoryFlag  HistoryKind = "flag"
)

// LabelMatcher is one `labels` filter of the instance list: Name=Value, or Name!=Value when
// Negate. It acts on the redacted labels.
type LabelMatcher struct {
	Name, Value string
	Negate      bool
}

// InstanceQuery is GET /alerting/instances: rule uids (none: every live rule), states (nil: every
// state but normal), label matchers, the page size and the cursor ("" for the first page).
type InstanceQuery struct {
	Rules  []string
	States []string
	Labels []LabelMatcher
	// Readable is the rules the caller may read (T11-024): only their instances are listed. The
	// zero value lists nothing.
	Readable RuleSet
	// ReadCheck re-checks each rule of the scan against the rule as the page's snapshot saw it
	// (#530): the instances of a rule that left the caller's teams after Readable was computed are
	// skipped. Nil keeps every instance Readable let through.
	ReadCheck RuleReadFilter
	Limit     int
	Cursor    string
}

// HistoryQuery is a history or notification page of one rule. From and To are set on a first
// page (the gateway resolves the default window); on a continuation they are nil or must equal the
// cursor's. Instance is an opaque instance id ("" for every instance); Kind is the transitions'
// kind filter (ignored by notifications).
type HistoryQuery struct {
	RuleUID  string
	From, To *time.Time
	Instance string
	Kind     HistoryKind
	Limit    int
	Cursor   string
	// Event, for notifications with an Instance: those of the event at this time (#792), whatever
	// From and To say; ReadCheck is then asked about the rule.
	Event     *time.Time
	ReadCheck RuleReadFilter
}

// RuleRef names the rule of a history page: the title is redacted.
type RuleRef struct {
	UID, Title      string
	Paused, Deleted bool
}

// AlertInstance is one alert instance as the API shows it. Instance is the opaque id; Value is
// nil when the last sample was not a finite number. RuleTitle, Labels and Annotations (the head's)
// are redacted.
type AlertInstance struct {
	Rule, Instance         string
	RuleTitle              string // "" in a feed row
	IsPlaceholder          bool
	State                  string
	Since                  time.Time
	ActiveAt, FiredAt      *time.Time
	ResolvedAt, LastEvalAt *time.Time
	Value                  *float64
	Flags                  []string
	DataStatus             string
	Severity               string
	EntityID, AckedBy      *uuid.UUID
	AckedByName            string // when it is a user's
	AckedAt                *time.Time
	Labels, Annotations    map[string]string
	LastNotification       *AlertNotification // the single-instance read only
	// Authz is the rule as the authoriser sees it, read in the instance's snapshot (#530; the
	// single-instance read only, never sent).
	Authz RuleAuthzRef
	// Incident is the incident the instance is active in, "INC-n" (the feed rows only, #695; ""
	// none).
	Incident string
}

// TransitionActor is who caused a transition (an ack, in part B); nil for the evaluator's rows.
type TransitionActor struct {
	Kind string
	ID   uuid.UUID
	Name string // of a user
}

// AlertTransition is one alert_transitions row: a state change, or a flag change (Kind flag).
type AlertTransition struct {
	At                      time.Time
	Kind                    string
	From                    *string
	To                      string
	FlagsBefore, FlagsAfter []string
	Instance                string
	RuleVersion             int64
	Severity, DataStatus    string
	Value, Threshold        *float64
	EntityID                *uuid.UUID
	Actor                   *TransitionActor
	Labels                  map[string]string
}

// HistorySummary is the first page's summary of a rule's window: state rows that entered firing,
// flap onsets (flag bit 3 set where it was clear, on either kind of row), the rule's last
// evaluation, and the firing episodes that started in the window and were acknowledged before its
// end with their mean time to acknowledge (MTTA, T16 §4.16; MttaMs nil when Acked is 0).
type HistorySummary struct {
	Fired, Flaps   int64
	LastEvalAt     *time.Time
	LastEvalStatus string
	Acked          int64
	MttaMs         *int64
}

// ContactPointRef is the contact point of a notification; Name is redacted.
type ContactPointRef struct {
	UID, Name string
	Deleted   bool
}

// AlertNotification is one alert's membership in one frozen notification job: what was sent for
// it, through which integration, and the job's outcome (kept current by the delivery_jobs
// trigger).
type AlertNotification struct {
	Job                uuid.UUID
	At                 time.Time
	Instance           string
	SentAs, AlertState string
	// StartsAt is the start of the alert as the message gives it: not always this event's (#792).
	StartsAt time.Time
	// Skipped says why an expired job was never sent (SkippedNewer, SkippedReceiver, SkippedPaused); ""
	// otherwise. MayHaveArrived is set on one that ended without a delivery while a try of it has no known
	// outcome; HeldForPause on one that waits for a paused rule. All three only in an event's messages.
	Skipped                      string
	MayHaveArrived, HeldForPause bool
	Reason                       string
	ContactPoint                 ContactPointRef
	IntegrationUID               string
	IntegrationKind              string
	RouteID                      string
	Outcome                      string
	Attempts                     int64
	FinishedAt                   *time.Time
	Truncated                    int64
}

// Attempt is one send of a notification job (notification_deliveries, attempt ≥ 1); Reason is
// redacted.
type Attempt struct {
	Attempt      int64
	At           time.Time
	Status       string
	ResponseCode *int64
	LatencyMs    *int64
	ErrorClass   string
	Reason       string
}

// Page is the paging of a history read: NextCursor is the opaque cursor ("" on the last page) and
// CursorTag its logical position and window ("end" on the last page), which the ETag hashes in
// place of the cursor so fresh nonces do not move it.
type Page struct {
	NextCursor string
	CursorTag  string
}

// InstancePage is a page of the instance list. Items are the encoded AlertInstance images, each
// encoded once, within the page's byte budget (#576 review r2 R2-2).
type InstancePage struct {
	Items []json.RawMessage
	Page
}

// TransitionPage is a page of a rule's transition history; Summary is set on the first page only.
type TransitionPage struct {
	Rule    RuleRef
	Authz   RuleAuthzRef      // the rule as the authoriser sees it, in the page's snapshot (#530)
	Items   []json.RawMessage // encoded AlertTransition images
	Summary *HistorySummary
	Page
}

// NotificationPage is a page of a rule's notification history.
type NotificationPage struct {
	Rule  RuleRef
	Authz RuleAuthzRef      // the rule as the authoriser sees it, in the page's snapshot (#530)
	Items []json.RawMessage // encoded AlertNotification images
	Page
	// Event is the event asked for (nil: none): a client knows by it that the page is for the event.
	Event *time.Time
	// ToldBefore is set on an event's first page when no message carries it as firing (#792).
	ToldBefore *ToldBefore
}

// AttemptPage is a page of a job's attempts.
type AttemptPage struct {
	Items []json.RawMessage // encoded Attempt images
	Page
}

// AlertHistory is the alert state and history API (internal/alerting/history): its reads and the
// ack write (#640). Errors: ErrNotFound (an unknown rule, instance or job), ErrScopeDenied (a
// restricted scope), ErrCursorInvalid, ErrAckNotActive (an ack outside firing, nodata or error),
// *HistoryUnavailable (503 with its reason), or a store error.
type AlertHistory interface {
	// SetAck acknowledges (ack) or unacknowledges one instance of a live rule in its current
	// episode and answers the instance as a read shows it (#640 §4.1). An ack that is already
	// effective, or an unack of an instance not acked, writes nothing. since, when set, is the start of
	// the run the caller means (ms): another run under way is ErrAckMoved, and nothing is written.
	SetAck(ctx context.Context, rc *RequestCtx, ruleUID, instance string, ack bool, since *time.Time) (AlertInstance, error)
	Instances(ctx context.Context, rc *RequestCtx, q InstanceQuery) (InstancePage, error)
	Instance(ctx context.Context, rc *RequestCtx, ruleUID, instance string) (AlertInstance, error)
	Transitions(ctx context.Context, rc *RequestCtx, q HistoryQuery) (TransitionPage, error)
	Notifications(ctx context.Context, rc *RequestCtx, q HistoryQuery) (NotificationPage, error)
	Attempts(ctx context.Context, rc *RequestCtx, job uuid.UUID, cursor string, limit int) (AttemptPage, error)
	// StateAt is the state of the organisation's alert instances at a past time (#666, ALR-021):
	// the non-normal instances of the rules visible and authorised at q.T, as the evaluator's
	// history shows them. Errors: *StateAtRange, *StateAtIncomplete, ErrStateAtTooBroad,
	// ErrScopeDenied, *HistoryUnavailable or a store error.
	StateAt(ctx context.Context, rc *RequestCtx, q StateAtQuery) (StateAtResult, error)
	// Events is a page of the alert events of the rules the caller may read (#792, T16-043).
	Events(ctx context.Context, rc *RequestCtx, q EventQuery) (EventPage, error)
	// Event is one event by its address, encoded (AlertEventDetail). One that isn't there, or may not be
	// read, is ErrNotFound, or *EventOutOfRetention when the time lies before the kept history.
	Event(ctx context.Context, rc *RequestCtx, q EventLookup) (json.RawMessage, error)
	// EventRule is the version of the rule that the event began under, as stored; errors as Event.
	EventRule(ctx context.Context, rc *RequestCtx, q EventLookup) (RuleVersion, error)
}

// The state-at bounds (#666 §3.1): a carry is due CarryAfter after the episode start or the last
// carry; the read scans [T − StateAtLookback, T] and refuses a window with a run longer than
// StateAtMaxGap without the leader's or a requested rule's evaluation.
const (
	CarryAfter      = 24 * time.Hour
	StateAtLookback = 48 * time.Hour
	StateAtMaxGap   = 21 * time.Hour
)

// The reasons of a StateAtIncomplete (422 alerts.stateAt.incomplete hint.reason).
const (
	StateAtBeforeCoverage = "beforeCoverage"
	StateAtEvaluatorGap   = "evaluatorGap"
	StateAtRuleGap        = "ruleGap"
	StateAtOlderRelease   = "olderRelease"
)

// StateAtQuery is GET /alerting/state-at: the time and the rule uids (at most 50; none = every
// rule visible at T). ReadCheck is required: it is asked about each rule as its head was at T
// (the owner team of that version); nil reads nothing.
type StateAtQuery struct {
	T         time.Time
	Rules     []string
	ReadCheck RuleReadFilter
}

// StateAtRange is a time whose lookback starts before the organisation's alert history floor (422
// alerts.stateAt.outOfRetention): Oldest is the oldest time that can be answered now.
type StateAtRange struct{ Oldest time.Time }

func (e *StateAtRange) Error() string {
	return "history: state-at before the retained history (oldest " + e.Oldest.UTC().Format(time.RFC3339) + ")"
}

// StateAtIncomplete is a time whose state the stored history cannot prove (422
// alerts.stateAt.incomplete): Reason is one of the StateAt* reasons.
type StateAtIncomplete struct{ Reason string }

func (e *StateAtIncomplete) Error() string { return "history: state-at incomplete: " + e.Reason }

// ErrStateAtTooBroad is a window scan of the authorised rules over its row cap (422
// alerts.stateAt.tooBroad).
var ErrStateAtTooBroad = errors.New("history: state-at scan over the row cap")

// StateAtPage is one page of state-at rows, prepared in the read's transaction and encoded after
// its commit, on workers goroutines (history.Prepared).
type StateAtPage interface {
	Encode(ctx context.Context, workers int) ([]json.RawMessage, error)
}

// StateAtResult is the pages of a state-at read, in (rule id, labels_hash) order.
type StateAtResult struct{ Pages []StateAtPage }

// ErrAckNotActive is an ack of an instance that is not firing, nodata or error (409
// alerts.ack.notActive).
var ErrAckNotActive = errors.New("history: the instance is not active")

// ErrAckMoved is an ack or unack of a run that is over: the instance is in another one, or in none (409
// alerts.ack.moved, #792).
var ErrAckMoved = errors.New("history: the instance is in another run")

// ErrCursorInvalid is a cursor that is forged, of another route or filter, or whose window differs
// from the request's from and to (400 history.cursor.invalid).
var ErrCursorInvalid = errors.New("history: cursor invalid")

// The reasons of a HistoryUnavailable (503 hint.reason).
const (
	ReasonRedactionFailed  = "redaction_policy_failed"
	ReasonSecretStore      = "secret_store_unconfigured"
	ReasonQueryTimeout     = "query_timeout"
	ReasonStoreUnavailable = "store_unavailable"
)

// HistoryUnavailable is a read that cannot be answered now: Reason is one of the Reason*
// constants. Err is the cause, for the logs only.
type HistoryUnavailable struct {
	Reason string
	Err    error
}

func (e *HistoryUnavailable) Error() string {
	if e.Err == nil {
		return "history unavailable: " + e.Reason
	}
	return "history unavailable: " + e.Reason + ": " + e.Err.Error()
}

func (e *HistoryUnavailable) Unwrap() error { return e.Err }

// RuleStates are the eight states of a rule in the rule list (#576 §4.6), in the API's order:
// paused, or the worst instance state, or normal. nolines: the last evaluation of a count of log lines found none.
var RuleStates = []string{StateNormal, StatePending, StateFiring, StateResolved, StateNoData, StateNoLines, StateError, StatePaused}

// RuleListItem is a rule of the rule list with its state (#576 §4.6): the worst instance state,
// the non-normal instance counts per state, and the rule's last evaluation.
type RuleListItem struct {
	RuleSummary
	// Authz is the rule as the list's snapshot saw it (never sent; #530).
	Authz RuleAuthzRef
	// OwnerTeam is the head spec's ownerTeam (sent, #529).
	OwnerTeam string
	// LinkSummary is the rule's stored links and their distinct boards; Links equals its Count.
	LinkSummary    RuleLinkSummary
	State          string
	Counts         map[string]int64
	LastEvalAt     *time.Time
	LastEvalStatus string
	Stopped        *DataStopped
	Outside        *OpenOutside
	// ManagedBy is the rule's managing source, "" when none (#672, T11-019).
	ManagedBy string
	// ETag is the rule's, as its read answers it (#883).
	ETag int64
}
