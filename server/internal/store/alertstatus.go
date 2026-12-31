package store

import (
	"context"
	"fmt"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// AlertingStatus reads GET /api/dash/v1/alerting/status (T16-039) in one READ ONLY snapshot bound
// to org: the alerting/leader lease, the live members and the synchronous-standby setting
// (coordination rows, no organisation), then org's evaluation, outbox, delivery and contact-point
// health and its pipeline health (#577) under row-level security (T11-003). It writes nothing and needs no lease.
func (d *Db) AlertingStatus(ctx context.Context, org core.OrgID) (core.AlertingStatus, error) {
	var st core.AlertingStatus
	err := d.TxWith(ctx, org, TxOptions{Snapshot: true}, func(ctx context.Context, tx *OrgTx) error {
		q, o := tx.q, pgUUID(org)
		l, err := q.StatusLease(ctx, core.JobAlertingLeader)
		if err != nil {
			return fmt.Errorf("store: status lease: %w", err)
		}
		st.Lease = core.LeaseRow{Holder: uuid.UUID(l.Holder.Bytes), Fencing: l.Fencing, AcquiredAt: pgTime(l.AcquiredAt),
			ExpiresAt: pgTime(l.ExpiresAt), PGNow: pgTime(l.PgNow), Live: l.Live}
		st.Now, st.SyncStandby = pgTime(l.PgNow), l.SyncStandby
		members, err := q.StatusMembers(ctx, core.MemberLiveness.Milliseconds())
		if err != nil {
			return fmt.Errorf("store: status members: %w", err)
		}
		st.Members = make([]core.Member, 0, len(members))
		for _, m := range members {
			st.Members = append(st.Members, core.Member{Instance: uuid.UUID(m.Instance.Bytes), Name: m.Name, Version: m.Version,
				Roles: m.Roles, StartedAt: pgTime(m.StartedAt), Heartbeat: pgTime(m.Heartbeat), Capabilities: m.Capabilities})
		}
		// The rate-limit activation (#633), deployment-wide, from the same snapshot.
		act, err := q.ActivationState(ctx, core.MemberLiveness.Milliseconds())
		if err != nil {
			return fmt.Errorf("store: status rate limits: %w", err)
		}
		st.RateLimits = core.RateLimitsState{State: APILimitsState(act.State), Since: pgTime(act.Since), NonCapable: act.NonCapable,
			OpenDigests: act.OpenDigests, PendingDigestJobs: act.PendingDigestJobs}
		ev, err := q.StatusEvaluation(ctx, o)
		if err != nil {
			return fmt.Errorf("store: status evaluation: %w", err)
		}
		st.Evaluation = core.EvaluationStatus{Rules: ev.Rules, Paused: ev.Paused, NeverEvaluated: ev.NeverEvaluated,
			Instances: ev.Instances, LastEvalAt: pgTime(ev.LastEvalAt), OldestEvalAt: pgTime(ev.OldestEvalAt), Since: pgTime(ev.Since),
			Evals: ev.Evals, Errors: ev.Errors, Late: ev.Late, Missed: ev.Missed}
		ob, err := q.DispatchProbe(ctx, o)
		if err != nil {
			return fmt.Errorf("store: status outbox: %w", err)
		}
		st.Outbox = core.QueueStatus{Pending: ob.Pending, Oldest: pgTime(ob.Oldest)}
		dj, err := q.DeliveryJobsStats(ctx, o)
		if err != nil {
			return fmt.Errorf("store: status delivery: %w", err)
		}
		st.Delivery = core.QueueStatus{Pending: dj.Pending, Oldest: pgTime(dj.OldestDue)}
		cps, err := q.StatusContactPoints(ctx, dbgen.StatusContactPointsParams{OrgID: o, MaxRows: core.MaxStatusContactPoints + 1})
		if err != nil {
			return fmt.Errorf("store: status contact points: %w", err)
		}
		if len(cps) > core.MaxStatusContactPoints {
			cps, st.Truncated = cps[:core.MaxStatusContactPoints], true
		}
		outcomes, err := tx.DeliveryOutcomes(ctx, st.Now.Add(-core.DeliveryHealthWindow))
		if err != nil {
			return err
		}
		st.ContactPoints = make([]core.ContactPointStatus, 0, len(cps))
		for _, c := range cps {
			st.ContactPoints = append(st.ContactPoints, core.ContactPointStatus{ID: c.ID.Bytes, UID: c.Uid, Name: c.Name,
				IsDefault: c.IsDefault, Pending: c.Pending, Outcomes: outcomes[uuid.UUID(c.ID.Bytes)]})
		}
		if st.Pipeline, err = tx.pipelineStatus(ctx); err != nil {
			return err
		}
		if st.Pipeline.Heartbeat, err = tx.heartbeatStatus(ctx); err != nil {
			return err
		}
		st.Pipeline.DeploymentHeartbeat, err = tx.DeploymentHeartbeat(ctx)
		return err
	})
	if err != nil {
		return core.AlertingStatus{}, err
	}
	return st, nil
}

// Backlog is one organisation's alerting backlog with ages computed by Postgres.
type Backlog struct {
	Events, Jobs                int64
	EventsAgeSec, JobsDueAgeSec float64
	// The jobs that only tell alerts after a mute (ADR-0098), which Jobs and JobsDueAgeSec leave out.
	MutedJobs      int64
	MutedDueAgeSec float64
}

// BacklogProbe reads the organisation's backlog (the backlog gauges, #580): its pending outbox
// events and unfinished delivery jobs, and the oldest of each as an age on the Postgres clock.
func (t *OrgTx) BacklogProbe(ctx context.Context) (Backlog, error) {
	r, err := t.q.BacklogProbe(ctx, pgUUID(t.org))
	if err != nil {
		return Backlog{}, fmt.Errorf("store: backlog probe: %w", err)
	}
	return Backlog{Events: r.Events, Jobs: r.Jobs, EventsAgeSec: r.EventsAgeS, JobsDueAgeSec: r.JobsDueAgeS,
		MutedJobs: r.MutedJobs, MutedDueAgeSec: r.MutedDueAgeS}, nil
}

// APILimitsState is the API's name of a delivery_activation state (#633): pending is
// pending_upgrade.
func APILimitsState(state string) string {
	if state == "pending" {
		return core.LimitsPendingUpgrade
	}
	return state
}
