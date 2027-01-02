package core

import (
	"time"
)

// The pipeline-health watchdog (#577 part A, T16-011, T16-017, ADR-0078): every serving replica
// checks each organisation's alerting pipeline every 30 s and notifies the organisation's
// fallback contact point of what it finds.

// PipelineKind is the kind of a pipeline alert.
type PipelineKind string

// The pipeline alert kinds (T16 §4.10 as built, plan #577 §4.1).
const (
	PipelineRuleNotEvaluating  PipelineKind = "rule_not_evaluating"
	PipelineEvaluationStalled  PipelineKind = "evaluation_stalled"
	PipelineNoLeader           PipelineKind = "no_leader"
	PipelineOutboxStalled      PipelineKind = "outbox_stalled"
	PipelineDispatchStalled    PipelineKind = "dispatch_stalled"
	PipelineIntegrationFailing PipelineKind = "integration_failing"
	// PipelineRateLimitsInactive: rate limits or email digest mode are configured but not
	// enforced (#633): deactivated, or pending an upgrade for 10 minutes.
	PipelineRateLimitsInactive PipelineKind = "rate_limits_inactive"
	// PipelineAuditCopyBehind: the copy of the audit log (ENT-019) waits for more than an hour.
	PipelineAuditCopyBehind PipelineKind = "audit_copy_behind"
)

// IntegrationOutcome is one finished notification job of an integration, as the outcome trigger
// recorded it: its done time and whether it was delivered (else it failed).
type IntegrationOutcome struct {
	At        time.Time
	Delivered bool
}

// The integration verdict's thresholds (T16-017, ALR-069).
const (
	// IntegrationConsecutive is the run of consecutive failures that marks an integration failing.
	IntegrationConsecutive = 3
	// IntegrationWindow is the window of the success ratio.
	IntegrationWindow = 15 * time.Minute
)

// IntegrationVerdict is whether an integration is failing (T16-017): "consecutive" when its run
// of consecutive failures is at least 3; else "ratio" when the outcomes strictly inside the last
// 15 minutes (at > now − 15 min) number at least one and fewer than half were delivered. There is
// no minimum number of outcomes (ALR-069).
func IntegrationVerdict(consecutive int64, outcomes []IntegrationOutcome, now time.Time) (failing bool, why string) {
	if consecutive >= IntegrationConsecutive {
		return true, "consecutive"
	}
	cut := now.Add(-IntegrationWindow)
	var total, delivered int
	for _, o := range outcomes {
		if !o.At.After(cut) {
			continue
		}
		total++
		if o.Delivered {
			delivered++
		}
	}
	// delivered/total < 0.5, in integers.
	if total >= 1 && 2*delivered < total {
		return true, "ratio"
	}
	return false, ""
}

// PipelineStatus is the status route's pipeline member (T16-039, #577): the requesting
// organisation's last watchdog pass, the leader gap, its fallback contact point, why
// notifications are blocked, and its pipeline alerts.
type PipelineStatus struct {
	LastPassAt time.Time // zero: never checked
	LeaderGap  time.Duration
	Fallback   *PipelineFallback
	Blocked    string // "", no_fallback or no_destination
	Alerts     []PipelineAlert
	Truncated  bool
	// Heartbeat is the organisation's heartbeat (#645); nil without a heartbeat contact point.
	Heartbeat *HeartbeatStatus
	// DeploymentHeartbeat is the leader's last deployment-heartbeat report (#645); nil without one.
	DeploymentHeartbeat *DeploymentHeartbeatStatus
}

// PipelineFallback is the organisation's live fallback contact point: its uid and whether it has
// an enabled integration.
type PipelineFallback struct {
	UID    string
	Usable bool
}

// PipelineAlert is one pipeline alert row. Delivered maps each lane (fallback integration uid) to
// the state its receiver holds; Detail holds the finding's details.
type PipelineAlert struct {
	Kind       PipelineKind
	Subject    string
	State      string // firing | resolved
	Since      time.Time
	ResolvedAt time.Time // zero while firing
	Delivered  map[string]string
	Detail     map[string]string
}

// MaxPipelineAlerts bounds the pipeline alerts of a status answer.
const MaxPipelineAlerts = 100
