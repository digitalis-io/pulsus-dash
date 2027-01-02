// Package watchdog is the pipeline-health watchdog (#577 part A, T16-011, T16-017, ADR-0078).
// Every serving replica runs it every 30 s, lease-free, on the Postgres clock. Per organisation
// one replica at a time (the pipeline_notify_state row, locked FOR UPDATE SKIP LOCKED) detects
// what is wrong with the organisation's alerting pipeline (Detect), records it in
// pipeline_alerts, and notifies the organisation's fallback contact point through one lane per
// fallback integration (DecideLane), each with at most one outstanding delivery job that carries
// the lane's full state. A lane's members advance only on a delivered job (Settle).
package watchdog

import (
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The watchdog's timings and bounds (plan #577 §3.3).
const (
	// Every is the pass interval.
	Every = 30 * time.Second
	// MinRevisit is how soon an organisation is checked again: a replica skips an organisation
	// another replica checked less than this ago.
	MinRevisit = 25 * time.Second
	// LagIntervals is how many intervals a rule may go without a completed tick.
	LagIntervals = 2
	// NoLeaderAfter is the leader gap that pages.
	NoLeaderAfter = 30 * time.Second
	// OutboxAfter is the age of the oldest pending outbox event that pages.
	OutboxAfter = 60 * time.Second
	// FlushStale is the age of the dispatcher's progress stamp that pages.
	FlushStale = 120 * time.Second
	// StampEvery is how often the dispatcher stamps its progress.
	StampEvery = 10 * time.Second
	// Window is the least time between two notifications of a lane with a change.
	Window = 5 * time.Minute
	// Repeat is the interval of an unchanged lane that holds something firing.
	Repeat = 4 * time.Hour
	// ClearHold is how long an integration verdict must stay false before its alert resolves.
	ClearHold = 10 * time.Minute
	// JobLifetime is a meta job's delivery lifetime.
	JobLifetime = 10 * time.Minute
	// MaxAlerts is the most members of one meta notification.
	MaxAlerts = 50
	// CollapseRules is the number of lagging rules that collapses them into evaluation_stalled.
	CollapseRules = 10
	// CollapseMinRules and CollapseRatio: with at least 4 live rules, half of them lagging also
	// collapses.
	CollapseMinRules = 4
	// OutcomeKeep is how long the outcome log is kept: the 15-minute ratio needs no more.
	OutcomeKeep = 16 * time.Minute
	// ResolvedKeep is how long a resolution no receiver is owed stays listed (the status route's
	// last 24 hours); an owed one is kept until it is delivered, whatever its age.
	ResolvedKeep = 24 * time.Hour
	// LimitsPendingAfter is how long configured rate limits may stay pending an upgrade before
	// rate_limits_inactive pages (#633).
	LimitsPendingAfter = 10 * time.Minute
	// AuditCopyAfter is how long the copy of the audit log may wait before audit_copy_behind pages (ENT-019).
	AuditCopyAfter = time.Hour
	// AuditCopyStands is how long this server must have seen it stand still besides: what is old may be on its way, as after a start. No wait of the copy's own takes longer.
	AuditCopyStands = 20 * time.Minute
	// AuditCopyForget is after how long without a look this server forgets what it saw of it: as a rule one server does nearly all looks. It is shorter than AuditCopyStands, so nobody who
	// remembers an older mark ends a warning that is right.
	AuditCopyForget = 5 * time.Minute
)

// The alert states. StateMaybeFiring is a receiver state only: a firing whose job's outcome is
// unknown (a send may have reached the receiver); it is owed a resolution like a delivered firing.
const (
	StateFiring      = "firing"
	StateResolved    = "resolved"
	StateMaybeFiring = "maybe_firing"
)

// The lane notification reasons (as the dispatcher's, T16-013).
const (
	ReasonFirst        = "first"
	ReasonNewAlerts    = "new_alerts"
	ReasonSomeResolved = "some_resolved"
	ReasonAllResolved  = "all_resolved"
	ReasonRepeat       = "repeat"
)

// Key names one pipeline alert in its organisation.
type Key struct {
	Kind    core.PipelineKind
	Subject string
}

// EKey names one episode of an alert: a refire after a resolution is a new episode.
type EKey struct {
	Key
	Episode int64
}

// RuleInput is one live rule: its pause flag, interval, last completed tick, the creation of its
// first version and its newest resume (zero times: none).
type RuleInput struct {
	ID         uuid.UUID
	UID        string
	Paused     bool
	Interval   time.Duration
	LastEvalAt time.Time
	CreatedAt  time.Time
	ResumedAt  time.Time
}

// LeaderInput is the alerting/leader lease as the snapshot saw it: whether it is live, its token,
// and the leader gap (0 while live, else now − vacant_since).
type LeaderInput struct {
	Live  bool
	Token int64
	Gap   time.Duration
}

// FlushInput is the dispatcher's progress stamp of the organisation (dispatch_state): Capable and
// Token are nil when NULL.
type FlushInput struct {
	Capable    *bool
	Token      *int64
	ProgressAt time.Time
}

// IntegrationInput is one enabled integration of a live contact point with its health.
type IntegrationInput struct {
	ContactPointUID  string
	ContactPointName string
	IntegrationUID   string
	Consecutive      int64
	Outcomes         []core.IntegrationOutcome
}

// OrgInput is what one organisation's detection reads, at the snapshot's Postgres now().
type OrgInput struct {
	Now             time.Time
	Bootstrap       bool // the bootstrap organisation: the only one paged for no_leader
	DeliveryEnabled bool
	Rules           []RuleInput
	Leader          LeaderInput
	OutboxOldest    time.Time // zero: no pending event
	Flush           FlushInput
	Integrations    []IntegrationInput
	// Firing are the alerts firing before this pass (the hysteresis of evaluation_stalled).
	Firing map[Key]bool
	// Limits is the rate-limit activation and whether the organisation configures a limit (#633).
	Limits LimitsInput
	// Copy is how the copy of the audit log goes; zero without it.
	Copy CopyInput
}

// CopyInput is since when the copy of the audit log waits (zero: it doesn't), and why ("": nobody knows). Stands is that this server has seen it do so for long enough with its mark at the same entry, and
// Moved that the mark is another one than at the look before.
type CopyInput struct {
	Since         time.Time
	Why           core.AuditCopyFault
	Stands, Moved bool
}

// LimitsInput is the deployment's rate-limit activation as the snapshot saw it (#633): its state
// (pending, active or deactivated), since when, the live members without the capability, and
// whether the organisation has a contact point rate limit or an email digest (Configured), or is
// the bootstrap organisation with host limits set (HostLimits).
type LimitsInput struct {
	State      string
	Since      time.Time
	NonCapable int64
	Configured bool
	HostLimits bool
}

// Finding is one condition Detect found, with its details (the alert's annotations).
type Finding struct {
	Key
	Detail map[string]string
}

// Row is a pipeline_alerts row.
type Row struct {
	Key
	Episode    int64
	State      string
	Since      time.Time
	ClearSince *time.Time
	ResolvedAt *time.Time
	Detail     map[string]string
}

// Sent is a pipeline_member_sent row: what a lane's receiver holds of one alert.
type Sent struct {
	Key
	Episode     int64
	State       string
	DeliveredAt time.Time
}

// JobMember is one member of an outstanding job: the alert and the state the job sends.
type JobMember struct {
	Kind    core.PipelineKind `json:"k"`
	Subject string            `json:"s"`
	Episode int64             `json:"e"`
	State   string            `json:"st"`
}

// Lane is a pipeline_lanes row: one fallback integration's lineage, cadence and outstanding job.
type Lane struct {
	FallbackUID    string
	FallbackGen    int64 // the fallback's generation: a reselection is a new lane
	IntegrationUID string
	// MaxMembers is the integration's own cap on a notification's alerts (a webhook's maxAlerts;
	// 0 none): a job never carries more than the integration sends.
	MaxMembers int
	Retired    bool
	Lineage    *uuid.UUID
	Seq        int64
	FirstKey   []byte
	JobID      *uuid.UUID
	JobMembers []JobMember
	JobOutcome string // "" while the job is outstanding
	JobDoneAt  time.Time
	JobUnknown bool // a send may have reached the receiver, or a delivered body dropped members
	LastSentAt *time.Time
}

// EKey is the row's episode key.
func (r Row) EKey() EKey { return EKey{r.Key, r.Episode} }

// EKey is the sent row's episode key.
func (s Sent) EKey() EKey { return EKey{s.Key, s.Episode} }

// EKey is the member's episode key.
func (m Member) EKey() EKey { return EKey{m.Key, m.Episode} }

// Outstanding reports whether the lane has a job whose outcome is not settled.
func (l Lane) Outstanding() bool { return l.JobID != nil }

// Member is one alert of a meta notification.
type Member struct {
	Key
	Episode    int64
	Status     string
	Since      time.Time
	ResolvedAt *time.Time
	Detail     map[string]string
}

// LanePlan is DecideLane's decision: whether the lane sends now, the reason and status of the
// notification, its members (at most MaxAlerts) and how many members were left out.
type LanePlan struct {
	Send    bool
	Reason  string
	Status  string
	Members []Member
	Left    int
}
