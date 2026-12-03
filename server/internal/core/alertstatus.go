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
	ContactPoints []ContactPointHealth // ordered by name (case-insensitive), then uid
	Truncated     bool                 // more than MaxStatusContactPoints contact points
	Self          uuid.UUID
	ClockOffset   time.Duration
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

// ContactPointHealth is one contact point's recent delivery outcomes (notification jobs only).
type ContactPointHealth struct {
	UID, Name                      string
	IsDefault                      bool
	Pending, Delivered1h, Failed1h int64
	LastDelivered, LastFailed      time.Time
}

// ContactPointHealthState summarises a contact point's last finished notification.
type ContactPointHealthState string

// The health states.
const (
	HealthUnknown ContactPointHealthState = "unknown" // no finished notification job is kept
	HealthHealthy ContactPointHealthState = "healthy" // the last finished job was delivered
	HealthFailing ContactPointHealthState = "failing" // the last finished job failed or expired
)

// Health is the state of the contact point's last finished notification job: failing when its
// last failure is at or after its last delivery.
func (c ContactPointHealth) Health() ContactPointHealthState {
	switch {
	case c.LastDelivered.IsZero() && c.LastFailed.IsZero():
		return HealthUnknown
	case !c.LastFailed.IsZero() && !c.LastFailed.Before(c.LastDelivered):
		return HealthFailing
	default:
		return HealthHealthy
	}
}
