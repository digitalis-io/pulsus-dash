package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The heartbeat's statements (#645, T11 §4.6, ADR-0079): the evaluator's event, the dispatcher's
// schedule state and enqueue, the contact-point flag and the deployment heartbeat's provisioning.
// Every method but Db.HeartbeatOrgIDs runs in an organisation-bound transaction (RLS) and names
// org_id explicitly.

// HeartbeatState is an organisation's heartbeat_state row (nil: NULL).
type HeartbeatState struct {
	RoutedTickAt  *time.Time
	RoutedEventID *int64
	SchedAt       *time.Time
	SchedTickAt   *time.Time
	EnqueuedAt    *time.Time
	Jobs          *int64
	StaleAt       *time.Time
	Blocked       string // "" or no_destination
	Fencing       int64
}

// HeartbeatContact is the live heartbeat contact point as the dispatcher reads it.
type HeartbeatContact struct {
	ID           uuid.UUID
	UID          string
	Integrations []byte
	Delivery     []byte
}

// heartbeatBody is a heartbeat event's body.
type heartbeatBody struct {
	V int    `json:"v"`
	T string `json:"t"`
}

// InsertHeartbeatEvent inserts the organisation's heartbeat event of ev.Tick (rule and labels
// NULL, its key HeartbeatEventKey); ok is false for a replay, which inserts nothing.
func (t *OrgTx) InsertHeartbeatEvent(ctx context.Context, ev core.HeartbeatEvent) (int64, bool, error) {
	body, err := json.Marshal(heartbeatBody{V: 1, T: ev.Tick.UTC().Format(time.RFC3339Nano)})
	if err != nil {
		return 0, false, fmt.Errorf("store: heartbeat event body: %w", err)
	}
	k := core.HeartbeatEventKey(t.org, ev.Tick)
	id, err := t.q.InsertHeartbeatEvent(ctx, dbgen.InsertHeartbeatEventParams{OrgID: pgUUID(t.org), IdemKey: k[:], Fencing: ev.Fencing, Body: body})
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("store: insert heartbeat event: %w", err)
	}
	return id, true, nil
}

// ParseHeartbeatBody returns a heartbeat event's tick.
func ParseHeartbeatBody(body []byte) (time.Time, error) {
	var b heartbeatBody
	if err := json.Unmarshal(body, &b); err != nil {
		return time.Time{}, fmt.Errorf("store: heartbeat body: %w", err)
	}
	if b.V != 1 {
		return time.Time{}, fmt.Errorf("store: heartbeat body version %d", b.V)
	}
	at, err := time.Parse(time.RFC3339Nano, b.T)
	if err != nil {
		return time.Time{}, fmt.Errorf("store: heartbeat body time: %w", err)
	}
	return at.UTC(), nil
}

// HeartbeatStateForUpdate creates the organisation's heartbeat_state row when absent (with
// fencing) and reads it FOR UPDATE: one ingest at a time decides the schedule.
func (t *OrgTx) HeartbeatStateForUpdate(ctx context.Context, fencing int64) (HeartbeatState, error) {
	if err := t.q.EnsureHeartbeatState(ctx, dbgen.EnsureHeartbeatStateParams{OrgID: pgUUID(t.org), Fencing: fencing}); err != nil {
		return HeartbeatState{}, fmt.Errorf("store: heartbeat state: %w", err)
	}
	r, err := t.q.HeartbeatStateForUpdate(ctx, pgUUID(t.org))
	if err != nil {
		return HeartbeatState{}, fmt.Errorf("store: heartbeat state: %w", err)
	}
	st := HeartbeatState{RoutedTickAt: tsPtr(r.RoutedTickAt), SchedAt: tsPtr(r.SchedAt), SchedTickAt: tsPtr(r.SchedTickAt),
		EnqueuedAt: tsPtr(r.EnqueuedAt), StaleAt: tsPtr(r.StaleAt), Blocked: r.Blocked.String, Fencing: r.Fencing}
	if r.RoutedEventID.Valid {
		v := r.RoutedEventID.Int64
		st.RoutedEventID = &v
	}
	if r.Jobs.Valid {
		v := r.Jobs.Int64
		st.Jobs = &v
	}
	return st, nil
}

// SaveHeartbeatState writes the row's columns and fencing.
func (t *OrgTx) SaveHeartbeatState(ctx context.Context, st HeartbeatState) error {
	p := dbgen.SaveHeartbeatStateParams{RoutedTickAt: optTS(st.RoutedTickAt), SchedAt: optTS(st.SchedAt), SchedTickAt: optTS(st.SchedTickAt),
		EnqueuedAt: optTS(st.EnqueuedAt), StaleAt: optTS(st.StaleAt), Blocked: optText(st.Blocked), Fencing: st.Fencing, OrgID: pgUUID(t.org)}
	if st.RoutedEventID != nil {
		p.RoutedEventID = pgtype.Int8{Int64: *st.RoutedEventID, Valid: true}
	}
	if st.Jobs != nil {
		p.Jobs = pgtype.Int8{Int64: *st.Jobs, Valid: true}
	}
	if err := t.q.SaveHeartbeatState(ctx, p); err != nil {
		return fmt.Errorf("store: save heartbeat state: %w", err)
	}
	return nil
}

// HeartbeatContactForShare reads the live heartbeat contact point FOR SHARE; ok is false without one.
func (t *OrgTx) HeartbeatContactForShare(ctx context.Context) (HeartbeatContact, bool, error) {
	rows, err := t.q.HeartbeatContactForShare(ctx, pgUUID(t.org))
	if err != nil {
		return HeartbeatContact{}, false, fmt.Errorf("store: heartbeat contact point: %w", err)
	}
	if len(rows) == 0 {
		return HeartbeatContact{}, false, nil
	}
	r := rows[0]
	return HeartbeatContact{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Integrations: []byte(r.Integrations), Delivery: []byte(r.Delivery)}, true, nil
}

// HeartbeatClock is Postgres's clock_timestamp(): read after every lock the schedule waits for.
func (t *OrgTx) HeartbeatClock(ctx context.Context) (time.Time, error) {
	now, err := t.q.HeartbeatClock(ctx)
	if err != nil {
		return time.Time{}, fmt.Errorf("store: heartbeat clock: %w", err)
	}
	return now.Time.UTC(), nil
}

// HeartbeatJob is one scheduled heartbeat send: send_at is Target, expires_at Target + E, due_at
// expires_at + 1 s; kind notification, fenced by the caller's token.
type HeartbeatJob struct {
	ID              uuid.UUID
	IdemKey         [32]byte
	ContactPointID  uuid.UUID
	IntegrationUID  string
	IntegrationIdx  int16
	IntegrationKind string
	MaxAttempts     int64
	TimeoutMs       int64
	Target          time.Time
	E               time.Duration
	Payload         []byte
}

// EnqueueHeartbeatJobs inserts every job (ON CONFLICT (org_id, idem_key) DO NOTHING), or none
// when the statement's own clock is past freshUntil (fresh false). It does not notify.
func (t *OrgTx) EnqueueHeartbeatJobs(ctx context.Context, jobs []HeartbeatJob, fencing int64, freshUntil time.Time) (bool, int64, error) {
	p := dbgen.EnqueueHeartbeatJobsParams{FreshUntil: ts(freshUntil), OrgID: pgUUID(t.org), Fencing: fencing}
	for _, j := range jobs {
		p.Ids = append(p.Ids, pgUUID(j.ID))
		p.IdemKeys = append(p.IdemKeys, j.IdemKey[:])
		p.ContactPoints = append(p.ContactPoints, pgUUID(j.ContactPointID))
		p.IntegrationUids = append(p.IntegrationUids, j.IntegrationUID)
		p.IntegrationIdxs = append(p.IntegrationIdxs, j.IntegrationIdx)
		p.IntegrationKinds = append(p.IntegrationKinds, j.IntegrationKind)
		p.MaxAttempts = append(p.MaxAttempts, j.MaxAttempts)
		p.TimeoutsMs = append(p.TimeoutsMs, j.TimeoutMs)
		p.SendAts = append(p.SendAts, ts(j.Target))
		p.EMs = append(p.EMs, j.E.Milliseconds())
		p.Payloads = append(p.Payloads, string(j.Payload))
	}
	r, err := t.q.EnqueueHeartbeatJobs(ctx, p)
	if err != nil {
		return false, 0, fmt.Errorf("store: enqueue heartbeat jobs: %w", err)
	}
	return r.Fresh, int64(r.Inserted), nil
}

// NotifyDeliveryJobs wakes every worker (NOTIFY dash_delivery_jobs at COMMIT).
func (t *OrgTx) NotifyDeliveryJobs(ctx context.Context) error {
	if err := t.q.NotifyDeliveryJobs(ctx); err != nil {
		return fmt.Errorf("store: notify delivery jobs: %w", err)
	}
	return nil
}

// HeartbeatTaken takes the organisation's contact-point flag lock and reports whether a live
// heartbeat contact point other than id exists (#645; the unique index contact_points_heartbeat
// backs it).
func (t *OrgTx) HeartbeatTaken(ctx context.Context, id uuid.UUID) (bool, error) {
	if err := t.LockContactPointFlags(ctx); err != nil {
		return false, err
	}
	taken, err := t.q.OtherHeartbeat(ctx, dbgen.OtherHeartbeatParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if err != nil {
		return false, fmt.Errorf("store: heartbeat check: %w", err)
	}
	return taken, nil
}

// LockContactPointFlags takes the organisation's contact-point flag lock (transaction-scoped).
func (t *OrgTx) LockContactPointFlags(ctx context.Context) error {
	if err := t.q.LockContactPointFlags(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: contact point flag lock: %w", err)
	}
	return nil
}

// ContactPointByUIDAnyForUpdate reads the uid's row, live or deleted (DeletedAt set), FOR UPDATE;
// ok is false when there is none.
func (t *OrgTx) ContactPointByUIDAnyForUpdate(ctx context.Context, uid string) (ContactPointRow, bool, error) {
	r, err := t.q.ContactPointByUIDAnyForUpdate(ctx, dbgen.ContactPointByUIDAnyForUpdateParams{OrgID: pgUUID(t.org), Uid: uid})
	if errors.Is(err, pgx.ErrNoRows) {
		return ContactPointRow{}, false, nil
	}
	if err != nil {
		return ContactPointRow{}, false, fmt.Errorf("store: contact point: %w", err)
	}
	out := ContactPointRow{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Name: r.Name, Integrations: []byte(r.Integrations), Delivery: []byte(r.Delivery),
		IsDefault: r.IsDefault, IsFallback: r.IsFallback, IsHeartbeat: r.IsHeartbeat, Version: r.Version, CreatedAt: r.CreatedAt.Time,
		UpdatedAt: r.UpdatedAt.Time, DeletedAt: tsPtr(r.DeletedAt), Templates: optBytes(r.Templates)}
	if r.ManagedBy.Valid {
		m := r.ManagedBy.String
		out.ManagedBy = &m
	}
	return out, true, nil
}

// RestoreContactPoint brings deleted contact point r.ID back, live and flagged as the heartbeat
// point, with r.Integrations, at version + 1.
func (t *OrgTx) RestoreContactPoint(ctx context.Context, r ContactPointRow) error {
	n, err := t.q.RestoreContactPoint(ctx, dbgen.RestoreContactPointParams{Integrations: r.Integrations, OrgID: pgUUID(t.org), ID: pgUUID(r.ID)})
	if err != nil {
		return fmt.Errorf("store: restore contact point: %w", err)
	}
	if n != 1 {
		return fmt.Errorf("store: restore contact point: %d rows", n)
	}
	return nil
}

// UpsertDeploymentHeartbeat writes the leader's report of the deployment heartbeat (reported_at
// now(), its token).
func (t *OrgTx) UpsertDeploymentHeartbeat(ctx context.Context, state core.DeploymentHeartbeat, reason string, fencing int64) error {
	if err := t.q.UpsertDeploymentHeartbeat(ctx, dbgen.UpsertDeploymentHeartbeatParams{OrgID: pgUUID(t.org), State: string(state),
		Reason: optText(reason), Fencing: fencing}); err != nil {
		return fmt.Errorf("store: deployment heartbeat: %w", err)
	}
	return nil
}

// DeploymentHeartbeat reads the leader's last report and the live managed point's uid; nil without
// a report, or outside the bootstrap organisation.
func (t *OrgTx) DeploymentHeartbeat(ctx context.Context) (*core.DeploymentHeartbeatStatus, error) {
	rows, err := t.q.DeploymentHeartbeatRow(ctx, dbgen.DeploymentHeartbeatRowParams{Uid: core.DeploymentHeartbeatUID,
		Owner: core.DeploymentHeartbeatOwner, OrgID: pgUUID(t.org)})
	if err != nil {
		return nil, fmt.Errorf("store: deployment heartbeat: %w", err)
	}
	if len(rows) == 0 {
		return nil, nil
	}
	r := rows[0]
	out := &core.DeploymentHeartbeatStatus{State: core.DeploymentHeartbeat(r.State), Reason: r.Reason, ReportedAt: r.ReportedAt.Time.UTC()}
	if r.ManagedUid != "" {
		uid := r.ManagedUid
		out.ContactPoint = &uid
	}
	return out, nil
}

// heartbeatStatus reads pipeline.heartbeat: nil without a live heartbeat point.
func (t *OrgTx) heartbeatStatus(ctx context.Context) (*core.HeartbeatStatus, error) {
	rows, err := t.q.StatusHeartbeat(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: status heartbeat: %w", err)
	}
	if len(rows) == 0 {
		return nil, nil
	}
	r := rows[0]
	var integs []struct {
		Disabled bool `json:"disabled"`
	}
	_ = json.Unmarshal([]byte(r.Integrations), &integs)
	usable := false
	for _, i := range integs {
		usable = usable || !i.Disabled
	}
	st := &core.HeartbeatStatus{ContactPoint: r.Uid, Usable: usable, LastTickAt: tsPtr(r.RoutedTickAt), LastEnqueuedAt: tsPtr(r.EnqueuedAt),
		NextSendAt: tsPtr(r.NextSendAt)}
	switch {
	case !usable || r.Blocked == core.HeartbeatNoDestination:
		st.Blocked = core.HeartbeatNoDestination
	case r.StaleAt.Valid:
		st.Blocked = core.HeartbeatStale
	}
	return st, nil
}

// NotifyAlertingRules wakes every evaluator's rule cache at COMMIT (NOTIFY dash_alerting_rules): a
// heartbeat point's flag or liveness changed (#645).
func (t *OrgTx) NotifyAlertingRules(ctx context.Context) error {
	if _, err := t.tx.Exec(ctx, "SELECT pg_notify($1, '')", string(core.NotifyAlertingRules)); err != nil {
		return fmt.Errorf("store: notify alerting rules: %w", err)
	}
	return nil
}
