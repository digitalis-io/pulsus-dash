package core

import (
	"context"
	"errors"
	"regexp"
	"strconv"
	"time"

	"github.com/google/uuid"
)

// The incident API (#695 part 1, T16 §4.15 and §5.1): the incidents the grouper writes (#678),
// listed, read with their members and timeline lanes, acknowledged, unacknowledged and resolved by
// a human, and streamed on the live feed. Every value derived from members comes from the members
// whose rule the caller may read (R; A is R's active ones): an incident with R empty is hidden,
// answered as unknown everywhere (T11-024, T16-036).

// NotifyIncidentFeed is the channel of incident changes: "<org>:<incident id>" for every write of
// an incidents or incident_alerts row (a trigger, migration 34).
const NotifyIncidentFeed NotifyChannel = "dash_incident_feed"

// The incident statuses as the API names them, and the list's "all" filter.
const (
	IncidentStatusOpen     = "open"
	IncidentStatusResolved = "resolved"
	IncidentStatusAll      = "all"
)

// AlertIncidentQuery is GET /alerting/incidents: the derived status filter (open, resolved or
// all), an optional window (an incident overlapping [From, To]), the rules the caller may read
// (Readable; the zero value lists nothing) and their re-check against the snapshot (ReadCheck; nil
// keeps every rule Readable let through), the page size and the cursor ("" for the first page).
type AlertIncidentQuery struct {
	Status    string
	From, To  *time.Time
	Readable  RuleSet
	ReadCheck RuleReadFilter
	Limit     int
	Cursor    string
}

// AlertIncident is one incident as the API shows it, derived from R (T16 §4.15 table): ID is
// "INC-n"; ResolvedAt and ResolvedBy are set only while the derived status is resolved; AckedAt
// and AckedBy are the stored ack; UnownedSince is nil when acked or when A is empty. EntityIDs are
// R's distinct entities, redacted as entity_id, sorted, at most 50. MergedInto is the incident a
// merged one merged into (#693; the detail only, "" otherwise); OriginEntity is the entity of R's
// earliest-joined member with role origin, redacted as entity_id ("" none).
type AlertIncident struct {
	ID                                    string
	Number                                int64
	Title, Severity, Status               string
	OpenedAt, LastOnsetAt, LastActivityAt time.Time
	ResolvedAt, AckedAt, UnownedSince     *time.Time
	ResolvedBy, AckedBy                   *uuid.UUID
	ResolvedByName, AckedByName           string // when they are a user's
	CareScore                             float64
	AlertCount, ActiveAlertCount          int
	EntityIDs                             []string
	FirstEntity                           string
	MergedInto                            string
	OriginEntity                          string
}

// AlertIncidentMember is one member of R: its rule uid and redacted title, its opaque instance id,
// its redacted labels and entity, its rule's head severity, its instance's current state, and its
// membership times and its role in the incident's origin analysis (origin, victim or none, #693).
type AlertIncidentMember struct {
	Rule, RuleTitle, Instance string
	Labels                    map[string]string
	EntityID, Severity, State string
	Role                      string
	JoinedAt                  time.Time
	LeftAt                    *time.Time
	Active, Sticky            bool
}

// IncidentSpan is a non-normal state of a member over [From, To) (To nil: still in it).
type IncidentSpan struct {
	State string
	From  time.Time
	To    *time.Time
}

// IncidentAckMark is a human ack (Acked) or unack of a member's instance.
type IncidentAckMark struct {
	At    time.Time
	Acked bool
}

// IncidentNotificationMark is one notification sent for a member.
type IncidentNotificationMark struct {
	At                               time.Time
	SentAs, IntegrationKind, Outcome string
}

// AlertIncidentLane is one member's timeline over the detail's window: its state spans, its acks
// and its notifications; Truncated when more than 500 transitions or 200 notifications fell in it.
type AlertIncidentLane struct {
	Spans         []IncidentSpan
	Acks          []IncidentAckMark
	Notifications []IncidentNotificationMark
	Truncated     bool
}

// AlertIncidentDetail is one incident with at most 200 members of R (the active ones first, then
// by joined time) and their lanes (Lanes[i] is Members[i]'s) over [TimelineFrom, TimelineTo].
type AlertIncidentDetail struct {
	AlertIncident
	Members                  []AlertIncidentMember
	Lanes                    []AlertIncidentLane
	MembersTruncated         bool
	TimelineFrom, TimelineTo time.Time
}

// AlertIncidentPage is a page of incidents, number descending; NextCursor is "" on the last page.
type AlertIncidentPage struct {
	Items      []AlertIncident
	NextCursor string
}

// IncidentAction is a human write of an incident.
type IncidentAction string

// The incident writes.
const (
	IncidentAck     IncidentAction = "ack"
	IncidentUnack   IncidentAction = "unack"
	IncidentResolve IncidentAction = "resolve"
)

// ErrIncidentNotOpen is an ack of an incident whose derived status is resolved (409
// alerts.incident.notOpen).
var ErrIncidentNotOpen = errors.New("incident is not open")

// ErrIncidentMerged is an ack or unack of an incident merged into another (409
// alerts.incident.merged, #693): its ack is frozen from the merge on; nothing is written.
var ErrIncidentMerged = errors.New("incident is merged")

// ErrIncidentPartialRead is a resolve of an incident with a member whose rule the caller may not
// read (403 forbidden, hint.reason incident.partialRead); nothing is written.
var ErrIncidentPartialRead = errors.New("incident has members the caller may not read")

// AlertIncidents is the incident API (internal/alerting/history). Errors: ErrNotFound (an id that
// is malformed, unknown, of another organisation or hidden), ErrScopeDenied, ErrCursorInvalid,
// ErrIncidentNotOpen, ErrIncidentMerged, ErrIncidentPartialRead, *HistoryUnavailable (503 with its reason) or a store
// error.
type AlertIncidents interface {
	Incidents(ctx context.Context, rc *RequestCtx, q AlertIncidentQuery) (AlertIncidentPage, error)
	Incident(ctx context.Context, rc *RequestCtx, id string, readable RuleSet, check RuleReadFilter) (AlertIncidentDetail, error)
	SetIncident(ctx context.Context, rc *RequestCtx, id string, a IncidentAction, readable RuleSet, check RuleReadFilter) (AlertIncident, error)
}

var incidentIDPattern = regexp.MustCompile(`^INC-[1-9][0-9]{0,17}$`)

// ParseIncidentID reads "INC-n" (n ≥ 1, no leading zero, at most 18 digits: always an int64).
func ParseIncidentID(s string) (int64, bool) {
	if !incidentIDPattern.MatchString(s) {
		return 0, false
	}
	n, err := strconv.ParseInt(s[len("INC-"):], 10, 64)
	if err != nil || n < 1 {
		return 0, false
	}
	return n, true
}

// IncidentID is incident number n's id, "INC-n".
func IncidentID(n int64) string { return "INC-" + strconv.FormatInt(n, 10) }
