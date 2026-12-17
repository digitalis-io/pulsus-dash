package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The PagerDuty incidents this server opened and still owes a resolve (#754, T16 §4.9): one row
// per alert group and destination. A destination is the routing-key secret (its ref, owner and
// rotated_at) and the region, compared by equality.

// PagerDutyDest is where an event went: the routing-key secret's ref, its owner (table, owner
// row, field) and the value's rotated_at, and the region.
type PagerDutyDest struct {
	SecretID  uuid.UUID
	Table     string
	Owner     uuid.UUID
	Field     string
	RotatedAt time.Time
	Region    string
}

// PagerDutyIncident is one row.
type PagerDutyIncident struct {
	ID         uuid.UUID
	CP         uuid.UUID
	UID        string
	GroupKey   string
	GroupHash  []byte
	Dedup      string
	Dest       PagerDutyDest
	State      string // open | orphaned | resolving
	ResolveJob *uuid.UUID
	Retained   bool
}

// PagerDutyOpen is an open row to orphan: its id, integration, group key and dedup key.
type PagerDutyOpen struct {
	ID       uuid.UUID
	CP       uuid.UUID
	UID      string
	GroupKey string
	Dedup    string
}

// PagerDutyIncidentAtDest locks the row of one group's destination: its id, state and whether
// there is one.
func (t *OrgTx) PagerDutyIncidentAtDest(ctx context.Context, cp uuid.UUID, uid string, groupHash []byte, d PagerDutyDest) (uuid.UUID, string, bool, error) {
	r, err := t.q.PagerDutyIncidentAtDest(ctx, dbgen.PagerDutyIncidentAtDestParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp),
		IntegrationUid: uid, GroupHash: groupHash, SecretID: pgUUID(d.SecretID), SecretRotatedAt: stamp(d.RotatedAt), Region: d.Region})
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, "", false, nil
	}
	if err != nil {
		return uuid.Nil, "", false, fmt.Errorf("store: pagerduty incident at destination: %w", err)
	}
	return uuid.UUID(r.ID.Bytes), r.State, true, nil
}

// InsertPagerDutyIncident inserts an open row (nothing when the destination's row exists).
func (t *OrgTx) InsertPagerDutyIncident(ctx context.Context, in PagerDutyIncident) error {
	err := t.q.InsertPagerDutyIncident(ctx, dbgen.InsertPagerDutyIncidentParams{OrgID: pgUUID(t.org), ID: pgUUID(in.ID), ContactPointID: pgUUID(in.CP),
		IntegrationUid: in.UID, GroupKey: in.GroupKey, GroupHash: in.GroupHash, DedupKey: in.Dedup, SecretID: pgUUID(in.Dest.SecretID),
		SecretTable: in.Dest.Table, SecretOwner: pgUUID(in.Dest.Owner), SecretField: in.Dest.Field, SecretRotatedAt: stamp(in.Dest.RotatedAt),
		Region: in.Dest.Region})
	if err != nil {
		return fmt.Errorf("store: insert pagerduty incident: %w", err)
	}
	return nil
}

// AdoptPagerDutyIncident takes an orphaned row back to open.
func (t *OrgTx) AdoptPagerDutyIncident(ctx context.Context, id uuid.UUID) error {
	if err := t.q.AdoptPagerDutyIncident(ctx, dbgen.AdoptPagerDutyIncidentParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: adopt pagerduty incident: %w", err)
	}
	return nil
}

// PagerDutyIncidentByID reads one row, and whether it exists.
func (t *OrgTx) PagerDutyIncidentByID(ctx context.Context, id uuid.UUID) (PagerDutyIncident, bool, error) {
	r, err := t.q.PagerDutyIncidentByID(ctx, dbgen.PagerDutyIncidentByIDParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if errors.Is(err, pgx.ErrNoRows) {
		return PagerDutyIncident{}, false, nil
	}
	if err != nil {
		return PagerDutyIncident{}, false, fmt.Errorf("store: pagerduty incident: %w", err)
	}
	out := PagerDutyIncident{ID: uuid.UUID(r.ID.Bytes), CP: uuid.UUID(r.ContactPointID.Bytes), UID: r.IntegrationUid, GroupKey: r.GroupKey,
		GroupHash: r.GroupHash, Dedup: r.DedupKey, State: r.State, Retained: r.Retained,
		Dest: PagerDutyDest{SecretID: uuid.UUID(r.SecretID.Bytes), Table: r.SecretTable, Owner: uuid.UUID(r.SecretOwner.Bytes), Field: r.SecretField,
			RotatedAt: r.SecretRotatedAt.Time, Region: r.Region}}
	if r.ResolveJob.Valid {
		j := uuid.UUID(r.ResolveJob.Bytes)
		out.ResolveJob = &j
	}
	return out, true, nil
}

// ClaimPagerDutyResolve marks the row resolving for its resolve job job; false when the row is
// gone or no longer owes that job.
func (t *OrgTx) ClaimPagerDutyResolve(ctx context.Context, id, job uuid.UUID) (bool, error) {
	n, err := t.q.ClaimPagerDutyResolve(ctx, dbgen.ClaimPagerDutyResolveParams{OrgID: pgUUID(t.org), ID: pgUUID(id), ResolveJob: pgUUID(job)})
	if err != nil {
		return false, fmt.Errorf("store: claim pagerduty resolve: %w", err)
	}
	return n > 0, nil
}

// DeletePagerDutyIncident deletes the row: in any state when job is nil (a delivered resolve),
// else only while it owes job. It returns the retained secret the row owned, if any.
func (t *OrgTx) DeletePagerDutyIncident(ctx context.Context, id uuid.UUID, job *uuid.UUID) (*uuid.UUID, error) {
	rows, err := t.q.DeletePagerDutyIncident(ctx, dbgen.DeletePagerDutyIncidentParams{OrgID: pgUUID(t.org), ID: pgUUID(id), ResolveJob: uuidOf(job)})
	if err != nil {
		return nil, fmt.Errorf("store: delete pagerduty incident: %w", err)
	}
	for _, r := range rows {
		if r.Retained {
			s := uuid.UUID(r.SecretID.Bytes)
			return &s, nil
		}
	}
	return nil, nil
}

// OpenPagerDutyIncidentsOfGroup locks the open rows of one group at contact point cp.
func (t *OrgTx) OpenPagerDutyIncidentsOfGroup(ctx context.Context, cp uuid.UUID, groupHash []byte) ([]PagerDutyOpen, error) {
	rows, err := t.q.OpenPagerDutyIncidentsOfGroup(ctx, dbgen.OpenPagerDutyIncidentsOfGroupParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp),
		GroupHash: groupHash})
	if err != nil {
		return nil, fmt.Errorf("store: open pagerduty incidents of a group: %w", err)
	}
	out := make([]PagerDutyOpen, 0, len(rows))
	for _, r := range rows {
		out = append(out, PagerDutyOpen{ID: uuid.UUID(r.ID.Bytes), CP: uuid.UUID(r.ContactPointID.Bytes), UID: r.IntegrationUid, GroupKey: r.GroupKey,
			Dedup: r.DedupKey})
	}
	return out, nil
}

// OpenPagerDutyIncidentsOfIntegrations locks the open rows of integrations uids at cp.
func (t *OrgTx) OpenPagerDutyIncidentsOfIntegrations(ctx context.Context, cp uuid.UUID, uids []string) ([]PagerDutyOpen, error) {
	rows, err := t.q.OpenPagerDutyIncidentsOfIntegrations(ctx, dbgen.OpenPagerDutyIncidentsOfIntegrationsParams{OrgID: pgUUID(t.org),
		ContactPointID: pgUUID(cp), Uids: uids})
	if err != nil {
		return nil, fmt.Errorf("store: open pagerduty incidents of integrations: %w", err)
	}
	out := make([]PagerDutyOpen, 0, len(rows))
	for _, r := range rows {
		out = append(out, PagerDutyOpen{ID: uuid.UUID(r.ID.Bytes), CP: uuid.UUID(r.ContactPointID.Bytes), UID: r.IntegrationUid, GroupKey: r.GroupKey,
			Dedup: r.DedupKey})
	}
	return out, nil
}

// OrphanPagerDutyIncident records that row id is owed a resolve by job.
func (t *OrgTx) OrphanPagerDutyIncident(ctx context.Context, id, job uuid.UUID) error {
	if err := t.q.OrphanPagerDutyIncident(ctx, dbgen.OrphanPagerDutyIncidentParams{OrgID: pgUUID(t.org), ID: pgUUID(id), ResolveJob: pgUUID(job)}); err != nil {
		return fmt.Errorf("store: orphan pagerduty incident: %w", err)
	}
	return nil
}

// PagerDutySecretUse is a row that sends with a stored secret: its id and the value's version.
type PagerDutySecretUse struct {
	ID        uuid.UUID
	SecretID  uuid.UUID
	RotatedAt time.Time
}

// PagerDutyIncidentsOfSecret locks the rows (any state) that send with the secret slot (table,
// owner, field).
func (t *OrgTx) PagerDutyIncidentsOfSecret(ctx context.Context, table string, owner uuid.UUID, field string) ([]PagerDutySecretUse, error) {
	rows, err := t.q.PagerDutyIncidentsOfSecret(ctx, dbgen.PagerDutyIncidentsOfSecretParams{OrgID: pgUUID(t.org), SecretTable: table,
		SecretOwner: pgUUID(owner), SecretField: field})
	if err != nil {
		return nil, fmt.Errorf("store: pagerduty incidents of a secret: %w", err)
	}
	out := make([]PagerDutySecretUse, 0, len(rows))
	for _, r := range rows {
		out = append(out, PagerDutySecretUse{ID: uuid.UUID(r.ID.Bytes), SecretID: uuid.UUID(r.SecretID.Bytes), RotatedAt: r.SecretRotatedAt.Time})
	}
	return out, nil
}

// RetainPagerDutySecret points row id at its retained copy of the routing key, which it owns.
func (t *OrgTx) RetainPagerDutySecret(ctx context.Context, id uuid.UUID, d PagerDutyDest) error {
	err := t.q.RetainPagerDutySecret(ctx, dbgen.RetainPagerDutySecretParams{OrgID: pgUUID(t.org), ID: pgUUID(id), SecretID: pgUUID(d.SecretID),
		SecretTable: d.Table, SecretOwner: pgUUID(d.Owner), SecretField: d.Field, SecretRotatedAt: stamp(d.RotatedAt)})
	if err != nil {
		return fmt.Errorf("store: retain pagerduty secret: %w", err)
	}
	return nil
}

// BoundResolveJob is a resolve job bound to a recorded destination: its stored body is the
// resolve event, due after Delay.
type BoundResolveJob struct {
	ID             uuid.UUID
	IdemKey        [32]byte
	ContactPointID uuid.UUID
	IntegrationUID string
	IntegrationIdx int16
	Delay          time.Duration
	MaxAttempts    int64
	TimeoutMs      int64
	Lifetime       time.Duration
	Fencing        int64
	Payload        []byte
	Body           []byte
	BodyHash       []byte
}

// EnqueueBoundResolve inserts the job (nothing when its idempotency key exists).
func (t *OrgTx) EnqueueBoundResolve(ctx context.Context, j BoundResolveJob) error {
	_, err := t.q.EnqueueBoundResolve(ctx, dbgen.EnqueueBoundResolveParams{OrgID: pgUUID(t.org), ID: pgUUID(j.ID), IdemKey: j.IdemKey[:],
		ContactPointID: pgUUID(j.ContactPointID), IntegrationUid: j.IntegrationUID, IntegrationIdx: j.IntegrationIdx, DelayMs: j.Delay.Milliseconds(),
		MaxAttempts: j.MaxAttempts, TimeoutMs: j.TimeoutMs, LifetimeMs: j.Lifetime.Milliseconds(), Fencing: j.Fencing, Payload: string(j.Payload),
		Body: j.Body, BodyHash: j.BodyHash})
	if err != nil {
		return fmt.Errorf("store: enqueue bound resolve: %w", err)
	}
	return nil
}

// BumpReceiverRevision retires the contact point's lineages at their next flush (#754), and with
// def the organisation's default-route lineages too.
func (t *OrgTx) BumpReceiverRevision(ctx context.Context, cp uuid.UUID, def bool) error {
	if err := t.q.BumpReceiverRevision(ctx, dbgen.BumpReceiverRevisionParams{OrgID: pgUUID(t.org), ID: pgUUID(cp)}); err != nil {
		return fmt.Errorf("store: bump receiver revision: %w", err)
	}
	if !def {
		return nil
	}
	if err := t.q.BumpRouteRevision(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: bump route revision: %w", err)
	}
	return nil
}
