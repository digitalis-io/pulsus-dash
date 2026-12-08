package core

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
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
	const step = 100 * time.Millisecond
	e := deliveryPoll*6/5 + time.Second
	if r := e % step; r != 0 {
		e += step - r
	}
	w := e + HeartbeatSendTimeout
	return HeartbeatBudget{E: e, W: w, P: time.Minute - w}
}

// heartbeatNS is the namespace of the synthetic rules' ids (uuid.NewSHA1).
var heartbeatNS = uuid.MustParse("6b1c9e8e-3f0a-5d2c-9a41-7c5e2f0b8d13")

func hbHash(prefix string, parts ...[]byte) [32]byte {
	h := sha256.New()
	h.Write([]byte(prefix))
	for _, p := range parts {
		h.Write(p)
	}
	var out [32]byte
	h.Sum(out[:0])
	return out
}

func be64(v int64) []byte {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], uint64(v)) //nolint:gosec // a bit pattern, not a size
	return b[:]
}

// HeartbeatOffset is the organisation's offset within the 30 s grid.
// be64(SHA-256("hb1o" ‖ org)[:8]) mod 30 000 ms: every replica computes the same grid.
func HeartbeatOffset(org OrgID) time.Duration {
	h := hbHash("hb1o", org[:])
	return time.Duration(binary.BigEndian.Uint64(h[:8])%uint64(HeartbeatEvery.Milliseconds())) * time.Millisecond //nolint:gosec // < 30 000
}

// HeartbeatRuleID is the synthetic rule's id of the organisation (never stored).
func HeartbeatRuleID(org OrgID) uuid.UUID { return uuid.NewSHA1(heartbeatNS, org[:]) }

// HeartbeatEventKey is the idempotency key of the organisation's heartbeat event for tick.
// SHA-256("hb1e" ‖ org ‖ be64(tick ms)).
func HeartbeatEventKey(org OrgID, tick time.Time) [32]byte {
	return hbHash("hb1e", org[:], be64(tick.UnixMilli()))
}

// HeartbeatJobKey is the idempotency key of one heartbeat send: the organisation, the contact
// point, the integration and the target.
// SHA-256("hb2j" ‖ org ‖ cp ‖ uid ‖ be64(target ms)): a target is never enqueued twice.
func HeartbeatJobKey(org OrgID, cp uuid.UUID, uid string, target time.Time) [32]byte {
	return hbHash("hb2j", org[:], cp[:], []byte(uid), be64(target.UnixMilli()))
}

// HeartbeatFingerprint is the 16-hex fingerprint of the organisation's Watchdog alert.
// 16 hex of SHA-256("hb1" ‖ org).
func HeartbeatFingerprint(org OrgID) string {
	h := hbHash("hb1", org[:])
	return hex.EncodeToString(h[:8])
}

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
	// DeploymentHeartbeatIntegration is the uid of its webhook integration (the API's integration
	// uids are at most 20 characters).
	DeploymentHeartbeatIntegration = "deployment-heartbeat"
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
