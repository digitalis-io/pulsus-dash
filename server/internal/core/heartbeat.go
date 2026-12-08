package core

import (
	"time"

	"github.com/google/uuid"
)

// The heartbeat (#645, ALR-070, T16-018, ADR-0079): a dead-man's switch. The leader's evaluator
// ticks a synthetic rule every 30 s for each organisation with a heartbeat contact point; the
// dispatcher turns a tick still fresh at its enqueue statement into a send schedule of jobs
// whose targets are P apart, so the receiver gets one notification at most every 60 s while the
// whole pipeline works, and none once any stage stops.

const (
	// HeartbeatEvery is the synthetic rule's interval.
	HeartbeatEvery = 30 * time.Second
	// HeartbeatFresh: a tick schedules sends only while the enqueue statement's clock is at most
	// this past it.
	HeartbeatFresh = 40 * time.Second
	// HeartbeatHorizon: a tick schedules targets up to this past it.
	HeartbeatHorizon = 65 * time.Second
	// HeartbeatSendTimeout caps a heartbeat send's timeout (timeout_ms = min(the point's, this)).
	HeartbeatSendTimeout = 5 * time.Second
)

// HeartbeatBudget is the heartbeat's timing budget for a delivery poll interval: E is how long
// after its target a job may still start its send, W how long after its target it arrives
// (E + the 5 s send timeout), and P the distance between two targets (60 s − W), so two arrivals
// are never more than 60 s apart.
type HeartbeatBudget struct{ E, W, P time.Duration }

// NewHeartbeatBudget returns the budget for deliveryPoll: E = 1.2·poll + 1 s rounded up to
// 100 ms, W = E + 5 s, P = 60 s − W.
func NewHeartbeatBudget(deliveryPoll time.Duration) HeartbeatBudget {
	return HeartbeatBudget{}
}

// HeartbeatOffset is the organisation's offset within the 30 s grid.
func HeartbeatOffset(org OrgID) time.Duration { return 0 }

// HeartbeatRuleID is the synthetic rule's id of the organisation (never stored).
func HeartbeatRuleID(org OrgID) uuid.UUID { return uuid.UUID{} }

// HeartbeatEventKey is the idempotency key of the organisation's heartbeat event for tick.
func HeartbeatEventKey(org OrgID, tick time.Time) [32]byte { return [32]byte{} }

// HeartbeatJobKey is the idempotency key of one heartbeat send: the organisation, the contact
// point, the integration and the target.
func HeartbeatJobKey(org OrgID, cp uuid.UUID, uid string, target time.Time) [32]byte {
	return [32]byte{}
}

// HeartbeatFingerprint is the 16-hex fingerprint of the organisation's Watchdog alert.
func HeartbeatFingerprint(org OrgID) string { return "" }

// HeartbeatEvent is one heartbeat outbox event the evaluator writes.
type HeartbeatEvent struct {
	Tick    time.Time
	Fencing int64
}

// The heartbeat status's block reasons.
const (
	HeartbeatNoDestination = "no_destination"
	HeartbeatStale         = "stale"
)

// HeartbeatStatus is the status route's pipeline.heartbeat (T16-039): the organisation's live
// heartbeat contact point, whether it has an enabled integration, the last tick the dispatcher
// routed, the last enqueue, the next pending send and why nothing is scheduled ("" when it is).
type HeartbeatStatus struct {
	ContactPoint                           string
	Usable                                 bool
	LastTickAt, LastEnqueuedAt, NextSendAt *time.Time
	Blocked                                string
}

const (
	// DeploymentHeartbeatUID is the uid of the deployment's heartbeat contact point (T19 §4.6).
	DeploymentHeartbeatUID = "dash-deployment-heartbeat"
	// DeploymentHeartbeatOwner is its managed_by.
	DeploymentHeartbeatOwner = "provisioning:heartbeat"
	// DeploymentHeartbeatName is its name.
	DeploymentHeartbeatName = "Deployment heartbeat"
	// DeploymentHeartbeatIntegration is the uid of its webhook integration.
	DeploymentHeartbeatIntegration = "dash-deployment-heartbeat-webhook"
	// ProvisioningPrefix starts the managed_by of every provisioned contact point.
	ProvisioningPrefix = "provisioning:"
)

// DeploymentHeartbeat is the state the leader last reported for the deployment heartbeat.
type DeploymentHeartbeat string

// The deployment heartbeat states.
const (
	DeploymentUnconfigured DeploymentHeartbeat = "unconfigured"
	DeploymentPending      DeploymentHeartbeat = "pending"
	DeploymentConflict     DeploymentHeartbeat = "conflict"
	DeploymentProvisioned  DeploymentHeartbeat = "provisioned"
)

// DeploymentHeartbeatStatus is the status route's pipeline.deploymentHeartbeat: the leader's last
// report and the live managed point's uid (nil when there is none).
type DeploymentHeartbeatStatus struct {
	State        DeploymentHeartbeat
	Reason       string
	ReportedAt   time.Time
	ContactPoint *string
}
