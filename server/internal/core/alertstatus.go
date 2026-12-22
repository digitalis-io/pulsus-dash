package core

import (
	"time"

	"github.com/google/uuid"
)

// AlertingStatus is GET /api/dash/v1/alerting/status (T16-039, #580): the leader lease, the live
// members and the synchronous-standby setting (deployment-wide, no organisation), and the
// evaluation, outbox, delivery and contact-point health of the requesting organisation, all read
// from Postgres in one snapshot; Self and ClockOffset are the answering replica's.
type AlertingStatus struct {
	Lease         LeaseRow // the alerting/leader row; Live is judged by the Postgres clock
	Now           time.Time
	Members       []Member // live members (heartbeat within MemberLiveness), oldest first
	SyncStandby   bool     // synchronous_standby_names is set (T19-019)
	Evaluation    EvaluationStatus
	Outbox        QueueStatus
	Delivery      QueueStatus
	ContactPoints []ContactPointStatus // ordered by name (case-insensitive), then uid
	Truncated     bool                 // more than MaxStatusContactPoints contact points
	Self          uuid.UUID
	ClockOffset   time.Duration
	// Pipeline is the organisation's pipeline health (#577): the watchdog's last pass, the
	// leader gap, the fallback and the pipeline alerts, from the same snapshot.
	Pipeline PipelineStatus
	// RateLimits is the deployment's rate-limit activation (#633), from the same snapshot.
	RateLimits RateLimitsState
}

// RateLimitsState is the rate-limit activation (#633, T16-015): the state (LimitsPendingUpgrade,
// LimitsActive or LimitsDeactivated) and when it was entered, the live members without the
// capability, and the deployment-wide open digests and unfinished digest jobs (the rollback waits
// for both to be 0).
type RateLimitsState struct {
	State                          string
	Since                          time.Time
	NonCapable                     int64
	OpenDigests, PendingDigestJobs int64
}

// MemberLiveness is how recent a members heartbeat must be for the member to count as live (three
// heartbeats).
const MemberLiveness = 15 * time.Second

// MaxStatusContactPoints bounds the contact points of a status answer.
const MaxStatusContactPoints = 1000

// EvaluationStatus is the organisation's rule evaluation health. Since is the start of the counted
// window (the previous whole hour); the zero time is "none".
type EvaluationStatus struct {
	Rules, Paused, NeverEvaluated, Instances int64
	LastEvalAt, OldestEvalAt                 time.Time
	Since                                    time.Time
	Evals, Errors, Late, Missed              int64
}

// QueueStatus is a backlog: its size and the time its oldest item became due (zero when none).
type QueueStatus struct {
	Pending int64
	Oldest  time.Time
}

// ContactPointStatus is one contact point in the status: its unfinished notification jobs and its
// delivery outcomes over DeliveryHealthWindow (notification_deliveries, T16-016).
type ContactPointStatus struct {
	ID        [16]byte
	UID, Name string
	IsDefault bool
	Pending   int64
	Outcomes  DeliveryOutcomes
}

// DeliveryHealthWindow is the window of a contact point's delivery health (T16-016: the last hour).
const DeliveryHealthWindow = time.Hour

// OutcomeCount is one final status of a contact point's notification_deliveries rows in the
// window: how many, and the newest row's time.
type OutcomeCount struct {
	N    int64
	Last time.Time
}

// DeliveryOutcomes are a contact point's rows in the window by final status (in_flight excluded),
// from the one shared outcome query (store: OrgTx.DeliveryOutcomes): Sends of notification jobs,
// Tests of test sends (every row of a kind=test job). Health reads Sends only.
type DeliveryOutcomes struct {
	Sends, Tests map[string]OutcomeCount
}

// ContactPointHealthState is a contact point's delivery health.
type ContactPointHealthState string

// The health states.
const (
	HealthUnknown  ContactPointHealthState = "unknown"  // no counted row in the window
	HealthHealthy  ContactPointHealthState = "healthy"  // every counted row delivered
	HealthDegraded ContactPointHealthState = "degraded" // the newest counted row delivered, the ratio below 1 but at least 0.5
	HealthFailing  ContactPointHealthState = "failing"  // the newest counted row is a failure, or the ratio is below 0.5
)

// healthFailures are the statuses that count against health (T16-016: expired with the failures;
// T16-019: a redaction_unavailable retry is a retrying row whose time is refreshed). in_flight is
// never counted; decisions that are not sends (coalesced, muted, silenced, inhibited) are left out,
// and test sends are never read (DeliveryOutcomes.Tests).
var healthFailures = map[string]bool{"failed": true, "expired": true, "retrying": true, "rate_limited": true, "unknown": true}

// DeliveryHealth is the T16-016 health of outcomes: the success ratio (delivered over delivered
// and failures; nil without a counted row), the counts, the newest delivery and failure, and the
// state. Every surface that shows contact-point health derives it here.
func DeliveryHealth(o DeliveryOutcomes) (state ContactPointHealthState, ratio *float64, delivered, failed int64, lastDelivered, lastFailed time.Time) {
	d := o.Sends["delivered"]
	delivered, lastDelivered = d.N, d.Last
	for st, c := range o.Sends {
		if healthFailures[st] {
			failed += c.N
			if c.Last.After(lastFailed) {
				lastFailed = c.Last
			}
		}
	}
	if delivered+failed == 0 {
		return HealthUnknown, nil, 0, 0, time.Time{}, time.Time{}
	}
	r := float64(delivered) / float64(delivered+failed)
	switch {
	case failed > 0 && !lastFailed.Before(lastDelivered), r < 0.5:
		state = HealthFailing
	case r < 1:
		state = HealthDegraded
	default:
		state = HealthHealthy
	}
	return state, &r, delivered, failed, lastDelivered, lastFailed
}

// Unsent is how many of DeliveryHealth's failures are messages that expired without a single try
// (#765); the rest are failed tries.
func Unsent(o DeliveryOutcomes) int64 { return o.Sends["expired"].N }
