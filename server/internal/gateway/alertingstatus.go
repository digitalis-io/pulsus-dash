package gateway

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// alertingStatusRoute is GET /api/dash/v1/alerting/status (T16-039, #580): hand-written like the
// other alerting routes, described in api/openapi.yaml and excluded from the generated server.
// Organisation-scoped (x-permission alert.rule.read); the local principal holds every permission
// (D12).
const alertingStatusRoute = "/api/dash/v1/alerting/status"

// statusTimeout bounds the whole snapshot, pool acquisition included: past it the route answers
// 503 (a variable for tests).
var statusTimeout = 5 * time.Second

// statusRoutes serves the status route over Deps.AlertingStatus.
type statusRoutes struct{ d Deps }

func (a *statusRoutes) mount(r chi.Router) { r.Get(alertingStatusRoute, a.get) }

// The JSON images of the AlertingStatus schemas: times are EpochMs, ages ms; null is none.
type (
	alertingLeaderJSON struct {
		Instance       uuid.UUID `json:"instance"`
		Name           *string   `json:"name"`
		Version        *string   `json:"version"`
		Since          int64     `json:"since"`
		Token          int64     `json:"token"`
		LeaseExpiresAt int64     `json:"leaseExpiresAt"`
	}
	alertingMemberJSON struct {
		Instance    uuid.UUID `json:"instance"`
		Name        string    `json:"name"`
		Roles       []string  `json:"roles"`
		Version     string    `json:"version"`
		StartedAt   int64     `json:"startedAt"`
		HeartbeatAt int64     `json:"heartbeatAt"`
		IsLeader    bool      `json:"isLeader"`
		// Capabilities are the features the member's binary obeys (#633); [] for an older one.
		Capabilities []string `json:"capabilities"`
	}
	// rateLimitsJSON is the RateLimitsState schema (#633): the activation and the deployment-wide
	// digest backlog the rollback waits on.
	rateLimitsJSON struct {
		State             string `json:"state"`
		Since             int64  `json:"since"`
		NonCapableMembers int64  `json:"nonCapableMembers"`
		OpenDigests       int64  `json:"openDigests"`
		PendingDigestJobs int64  `json:"pendingDigestJobs"`
	}
	alertingEvaluationJSON struct {
		Rules           int64  `json:"rules"`
		Paused          int64  `json:"paused"`
		NeverEvaluated  int64  `json:"neverEvaluated"`
		Instances       int64  `json:"instances"`
		LastEvalAt      *int64 `json:"lastEvalAt"`
		OldestEvalAgeMs *int64 `json:"oldestEvalAgeMs"`
		Since           int64  `json:"since"`
		Evals           int64  `json:"evals"`
		Errors          int64  `json:"errors"`
		Late            int64  `json:"late"`
		Missed          int64  `json:"missed"`
	}
	alertingQueueJSON struct {
		Pending     int64  `json:"pending"`
		OldestAgeMs *int64 `json:"oldestAgeMs"`
	}
	alertingContactPointJSON struct {
		UID             string   `json:"uid"`
		Name            string   `json:"name"`
		IsDefault       bool     `json:"isDefault"`
		Health          string   `json:"health"`
		SuccessRatio    *float64 `json:"successRatio"`
		Pending         int64    `json:"pending"`
		Delivered1h     int64    `json:"delivered1h"`
		Failed1h        int64    `json:"failed1h"`
		Unsent1h        int64    `json:"unsent1h"`
		LastDeliveredAt *int64   `json:"lastDeliveredAt"`
		LastFailedAt    *int64   `json:"lastFailedAt"`
	}
	alertingPostgresJSON struct {
		SynchronousStandby bool `json:"synchronousStandby"`
	}
	alertingFallbackJSON struct {
		UID    string `json:"uid"`
		Usable bool   `json:"usable"`
	}
	alertingPipelineAlertJSON struct {
		Kind       string            `json:"kind"`
		Subject    string            `json:"subject"`
		State      string            `json:"state"`
		Since      int64             `json:"since"`
		ResolvedAt *int64            `json:"resolvedAt"`
		Delivered  map[string]string `json:"delivered"`
		Detail     map[string]string `json:"detail"`
	}
	alertingHeartbeatJSON struct {
		ContactPoint   string  `json:"contactPoint"`
		Usable         bool    `json:"usable"`
		LastTickAt     *int64  `json:"lastTickAt"`
		LastEnqueuedAt *int64  `json:"lastEnqueuedAt"`
		NextSendAt     *int64  `json:"nextSendAt"`
		Blocked        *string `json:"blocked"`
	}
	alertingDeploymentHeartbeatJSON struct {
		State        string  `json:"state"`
		Reason       *string `json:"reason"`
		ReportedAt   int64   `json:"reportedAt"`
		ContactPoint *string `json:"contactPoint"`
	}
	alertingPipelineJSON struct {
		LastPassAt          *int64                           `json:"lastPassAt"`
		LeaderGapMs         int64                            `json:"leaderGapMs"`
		Fallback            *alertingFallbackJSON            `json:"fallback"`
		Blocked             *string                          `json:"blocked"`
		Alerts              []alertingPipelineAlertJSON      `json:"alerts"`
		AlertsTruncated     bool                             `json:"alertsTruncated"`
		Heartbeat           *alertingHeartbeatJSON           `json:"heartbeat"`
		DeploymentHeartbeat *alertingDeploymentHeartbeatJSON `json:"deploymentHeartbeat"`
	}
	alertingStatusJSON struct {
		Mode                   string                     `json:"mode"`
		Shards                 int                        `json:"shards"`
		Self                   uuid.UUID                  `json:"self"`
		ClockOffsetMs          float64                    `json:"clockOffsetMs"`
		Leader                 *alertingLeaderJSON        `json:"leader"`
		Members                []alertingMemberJSON       `json:"members"`
		Postgres               alertingPostgresJSON       `json:"postgres"`
		Evaluation             alertingEvaluationJSON     `json:"evaluation"`
		Outbox                 alertingQueueJSON          `json:"outbox"`
		Delivery               alertingQueueJSON          `json:"delivery"`
		ContactPoints          []alertingContactPointJSON `json:"contactPoints"`
		ContactPointsTruncated bool                       `json:"contactPointsTruncated"`
		Pipeline               alertingPipelineJSON       `json:"pipeline"`
		RateLimits             rateLimitsJSON             `json:"rateLimits"`
	}
)

func (a *statusRoutes) get(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), statusTimeout)
	defer cancel()
	if a.d.AlertingStatus == nil || a.d.Org.IsZero() {
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	st, err := a.d.AlertingStatus(ctx, a.d.Org)
	if err != nil {
		if !errors.Is(err, context.Canceled) {
			a.d.Logger.ErrorContext(ctx, "alerting status", "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		}
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	writeJSON(w, http.StatusOK, toStatusJSON(st))
}

// toStatusJSON maps the snapshot (T16-039): mode leader with one shard; leader null unless the
// lease is live, its name and version null when the holder has no live members row; isLeader only
// on the holder of a live lease; ages from the Postgres clock (st.Now), never negative.
func toStatusJSON(st core.AlertingStatus) alertingStatusJSON {
	out := alertingStatusJSON{Mode: "leader", Shards: 1, Self: st.Self,
		ClockOffsetMs: float64(st.ClockOffset) / float64(time.Millisecond),
		Members:       make([]alertingMemberJSON, 0, len(st.Members)),
		Postgres:      alertingPostgresJSON{SynchronousStandby: st.SyncStandby},
		Outbox:        queueJSON(st.Outbox, st.Now), Delivery: queueJSON(st.Delivery, st.Now),
		ContactPoints:          make([]alertingContactPointJSON, 0, len(st.ContactPoints)),
		ContactPointsTruncated: st.Truncated}
	if st.Lease.Live {
		out.Leader = &alertingLeaderJSON{Instance: st.Lease.Holder, Since: st.Lease.AcquiredAt.UnixMilli(), Token: st.Lease.Fencing,
			LeaseExpiresAt: st.Lease.ExpiresAt.UnixMilli()}
	}
	for _, m := range st.Members {
		leads := st.Lease.Live && m.Instance == st.Lease.Holder
		if leads {
			out.Leader.Name, out.Leader.Version = &m.Name, &m.Version
		}
		roles := m.Roles
		if roles == nil {
			roles = []string{}
		}
		caps := m.Capabilities
		if caps == nil {
			caps = []string{}
		}
		out.Members = append(out.Members, alertingMemberJSON{Instance: m.Instance, Name: m.Name, Roles: roles, Version: m.Version,
			StartedAt: m.StartedAt.UnixMilli(), HeartbeatAt: m.Heartbeat.UnixMilli(), IsLeader: leads, Capabilities: caps})
	}
	rl := st.RateLimits
	out.RateLimits = rateLimitsJSON{State: rl.State, Since: rl.Since.UnixMilli(), NonCapableMembers: rl.NonCapable, OpenDigests: rl.OpenDigests,
		PendingDigestJobs: rl.PendingDigestJobs}
	if out.RateLimits.State == "" {
		out.RateLimits.State = core.LimitsPendingUpgrade
	}
	ev := st.Evaluation
	out.Evaluation = alertingEvaluationJSON{Rules: ev.Rules, Paused: ev.Paused, NeverEvaluated: ev.NeverEvaluated, Instances: ev.Instances,
		LastEvalAt: epochOrNil(ev.LastEvalAt), OldestEvalAgeMs: ageOrNil(ev.OldestEvalAt, st.Now), Since: ev.Since.UnixMilli(),
		Evals: ev.Evals, Errors: ev.Errors, Late: ev.Late, Missed: ev.Missed}
	for _, c := range st.ContactPoints {
		state, ratio, delivered, failed, lastDelivered, lastFailed := core.DeliveryHealth(c.Outcomes)
		out.ContactPoints = append(out.ContactPoints, alertingContactPointJSON{UID: c.UID, Name: c.Name, IsDefault: c.IsDefault,
			Health: string(state), SuccessRatio: ratio, Pending: c.Pending, Delivered1h: delivered, Failed1h: failed, Unsent1h: core.Unsent(c.Outcomes),
			LastDeliveredAt: epochOrNil(lastDelivered), LastFailedAt: epochOrNil(lastFailed)})
	}
	out.Pipeline = pipelineJSON(st.Pipeline)
	return out
}

// pipelineJSON maps the pipeline member (#577): the last pass and resolved times in ms or null,
// the gap in ms, the fallback or null, the block reason or null.
func pipelineJSON(p core.PipelineStatus) alertingPipelineJSON {
	out := alertingPipelineJSON{LastPassAt: epochOrNil(p.LastPassAt), LeaderGapMs: max(p.LeaderGap, 0).Milliseconds(),
		Alerts: make([]alertingPipelineAlertJSON, 0, len(p.Alerts)), AlertsTruncated: p.Truncated}
	if p.Fallback != nil {
		out.Fallback = &alertingFallbackJSON{UID: p.Fallback.UID, Usable: p.Fallback.Usable}
	}
	if p.Blocked != "" {
		b := p.Blocked
		out.Blocked = &b
	}
	if h := p.Heartbeat; h != nil {
		out.Heartbeat = &alertingHeartbeatJSON{ContactPoint: h.ContactPoint, Usable: h.Usable, LastTickAt: epochPtr(h.LastTickAt),
			LastEnqueuedAt: epochPtr(h.LastEnqueuedAt), NextSendAt: epochPtr(h.NextSendAt)}
		if h.Blocked != "" {
			b := h.Blocked
			out.Heartbeat.Blocked = &b
		}
	}
	if d := p.DeploymentHeartbeat; d != nil {
		out.DeploymentHeartbeat = &alertingDeploymentHeartbeatJSON{State: string(d.State), ReportedAt: d.ReportedAt.UnixMilli(), ContactPoint: d.ContactPoint}
		if d.Reason != "" {
			r := d.Reason
			out.DeploymentHeartbeat.Reason = &r
		}
	}
	for _, a := range p.Alerts {
		delivered, detail := a.Delivered, a.Detail
		if delivered == nil {
			delivered = map[string]string{}
		}
		if detail == nil {
			detail = map[string]string{}
		}
		out.Alerts = append(out.Alerts, alertingPipelineAlertJSON{Kind: string(a.Kind), Subject: a.Subject, State: a.State,
			Since: a.Since.UnixMilli(), ResolvedAt: epochOrNil(a.ResolvedAt), Delivered: delivered, Detail: detail})
	}
	return out
}

func queueJSON(q core.QueueStatus, now time.Time) alertingQueueJSON {
	return alertingQueueJSON{Pending: q.Pending, OldestAgeMs: ageOrNil(q.Oldest, now)}
}

// epochPtr is *t in ms since the epoch, or nil.
func epochPtr(t *time.Time) *int64 {
	if t == nil {
		return nil
	}
	return epochOrNil(*t)
}

// epochOrNil is t in ms since the epoch, or nil for the zero time.
func epochOrNil(t time.Time) *int64 {
	if t.IsZero() {
		return nil
	}
	ms := t.UnixMilli()
	return &ms
}

// ageOrNil is now − t in ms (0 when t is later), or nil for the zero time.
func ageOrNil(t, now time.Time) *int64 {
	if t.IsZero() {
		return nil
	}
	ms := max(now.Sub(t), 0).Milliseconds()
	return &ms
}
