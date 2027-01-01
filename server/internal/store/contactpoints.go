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

// The contact-point API's statements (#600, T11 §4.6). Every method runs in an
// organisation-bound transaction (RLS) and names org_id explicitly. Only live rows are read;
// a deleted row keeps its uid reserved.

// ContactPointListLimit is the most rows ListContactPoints returns: one more than a list shows,
// so the caller can tell that the list is truncated.
const ContactPointListLimit = 1001

// TestOutcome is a test job's state and its last send (attempt ≥ 1). Attempt is nil when no
// send was marked; its pointer fields are nil when NULL. TokenClass and TokenReason are the last
// failed token request's (#602), "" without one.
type TestOutcome struct {
	Status      string // pending | delivered | failed | expired
	Done        bool
	LastError   string
	Attempt     *TestAttempt
	TokenClass  string
	TokenReason string
}

// HideAuthJobs marks the pending jobs of the contact point's integrations uids as needing
// webhook_auth_v1 (#602): from then on they are invisible to a session without the capability.
// The caller holds the contact point FOR UPDATE.
func (t *OrgTx) HideAuthJobs(ctx context.Context, contactPoint uuid.UUID, uids []string) (int64, error) {
	n, err := t.q.HideAuthJobs(ctx, dbgen.HideAuthJobsParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(contactPoint), Uids: uids})
	if err != nil {
		return 0, fmt.Errorf("store: hide auth jobs: %w", err)
	}
	return n, nil
}

// CapActive reports whether the capability's activation is active, reading its row FOR SHARE
// until COMMIT: a non-capable heartbeat's deactivation waits for this transaction (#602). A
// capability without a row is not active.
func (t *OrgTx) CapActive(ctx context.Context, capability string) (bool, error) {
	ok, err := t.q.CapActive(ctx, capability)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("store: capability active: %w", err)
	}
	return ok, nil
}

// TestAttempt is the last attempt row of a test job.
type TestAttempt struct {
	Status         string
	ResponseCode   *int64
	ContentType    *string
	ResponseLength *int64
	LatencyMs      *int64
	ErrorClass     *string
	Refusal        string // the recorded refusal reason (core.DeliveryRefusals), "" for none (#767)
}

type contactPointCols struct {
	ID           pgtype.UUID
	Uid          string
	Name         string
	Integrations string
	Delivery     string
	IsDefault    bool
	IsFallback   bool
	IsHeartbeat  bool
	Version      int64
	ManagedBy    pgtype.Text
	CreatedAt    pgtype.Timestamptz
	UpdatedAt    pgtype.Timestamptz
	Templates    string
}

func contactPointRow(r contactPointCols) ContactPointRow {
	out := ContactPointRow{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Name: r.Name, Integrations: []byte(r.Integrations), Delivery: []byte(r.Delivery),
		IsDefault: r.IsDefault, IsFallback: r.IsFallback, IsHeartbeat: r.IsHeartbeat, Version: r.Version, CreatedAt: r.CreatedAt.Time,
		UpdatedAt: r.UpdatedAt.Time, Templates: optBytes(r.Templates)}
	if r.ManagedBy.Valid {
		m := r.ManagedBy.String
		out.ManagedBy = &m
	}
	return out
}

// ContactPointSummaryRow is a live contact point as the list reads it: no settings or delivery.
type ContactPointSummaryRow struct {
	UID          string
	Name         string
	IsDefault    bool
	IsFallback   bool
	IsHeartbeat  bool
	Version      int64
	UpdatedAt    time.Time
	ManagedBy    string // "" when NULL (#763)
	Integrations []IntegrationSummary
}

// IntegrationSummary is one integration of a list row.
type IntegrationSummary struct {
	UID      string `json:"uid"`
	Kind     string `json:"kind"`
	Disabled bool   `json:"disabled"`
}

// ListContactPoints returns the live contact points ordered by lower(name), uid, at most
// ContactPointListLimit, each integration projected in SQL to (uid, kind, disabled).
func (t *OrgTx) ListContactPoints(ctx context.Context) ([]ContactPointSummaryRow, error) {
	rows, err := t.q.ListContactPoints(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: list contact points: %w", err)
	}
	out := make([]ContactPointSummaryRow, 0, len(rows))
	for _, r := range rows {
		row := ContactPointSummaryRow{UID: r.Uid, Name: r.Name, IsDefault: r.IsDefault, IsFallback: r.IsFallback, IsHeartbeat: r.IsHeartbeat, Version: r.Version,
			UpdatedAt: r.UpdatedAt.Time, ManagedBy: text(r.ManagedBy)}
		if err := json.Unmarshal([]byte(r.Integrations), &row.Integrations); err != nil {
			return nil, fmt.Errorf("store: list contact points: integrations of %s: %w", r.Uid, err)
		}
		out = append(out, row)
	}
	return out, nil
}

// LockContactPoint reads a live contact point FOR UPDATE; core.ErrNotFound when absent or deleted.
func (t *OrgTx) LockContactPoint(ctx context.Context, uid string) (ContactPointRow, error) {
	r, err := t.q.LockContactPoint(ctx, dbgen.LockContactPointParams{OrgID: pgUUID(t.org), Uid: uid})
	if errors.Is(err, pgx.ErrNoRows) {
		return ContactPointRow{}, core.ErrNotFound
	}
	if err != nil {
		return ContactPointRow{}, fmt.Errorf("store: lock contact point: %w", err)
	}
	return contactPointRow(contactPointCols(r)), nil
}

// ContactPointByUID reads a live contact point (no lock); core.ErrNotFound when absent or deleted.
func (t *OrgTx) ContactPointByUID(ctx context.Context, uid string) (ContactPointRow, error) {
	r, err := t.q.ContactPointByUID(ctx, dbgen.ContactPointByUIDParams{OrgID: pgUUID(t.org), Uid: uid})
	if errors.Is(err, pgx.ErrNoRows) {
		return ContactPointRow{}, core.ErrNotFound
	}
	if err != nil {
		return ContactPointRow{}, fmt.Errorf("store: contact point: %w", err)
	}
	return contactPointRow(contactPointCols(r)), nil
}

// CreateContactPoint inserts r (ID, UID, Name, Delivery, IsDefault, IsFallback, IsHeartbeat,
// ManagedBy, Templates) with no integrations, at version 1 or, after freed (nil: none), the version that follows it; false when the uid is
// taken (live or deleted). A second default fails with 23505 on contact_points_default, a second fallback on
// contact_points_fallback, a second heartbeat point on contact_points_heartbeat
// (UniqueConstraint); both flags with 23514.
func (t *OrgTx) CreateContactPoint(ctx context.Context, r ContactPointRow, freed *FreedContactPoint) (bool, error) {
	p := dbgen.CreateContactPointParams{OrgID: pgUUID(t.org), ID: pgUUID(r.ID), Uid: r.UID, Name: r.Name,
		Delivery: r.Delivery, IsDefault: r.IsDefault, IsFallback: r.IsFallback, IsHeartbeat: r.IsHeartbeat, Templates: r.Templates, Version: 1}
	if freed != nil {
		p.Version, p.FallbackGeneration, p.ReceiverRevision = freed.version+1, freed.fallbackGeneration, freed.receiverRevision+1
	}
	if r.ManagedBy != nil {
		p.ManagedBy = pgtype.Text{String: *r.ManagedBy, Valid: true}
	}
	n, err := t.q.CreateContactPoint(ctx, p)
	if err != nil {
		return false, fmt.Errorf("store: create contact point: %w", err)
	}
	return n == 1, nil
}

// FreedContactPoint is what goes on from a deleted contact point to the next one of its uid: the version (its ETag), and the two
// counters that the watchdog and the dispatcher compare by uid. ID is the deleted one's.
type FreedContactPoint struct {
	ID                                            uuid.UUID
	version, fallbackGeneration, receiverRevision int64
}

// FreeContactPointUID gives a deleted contact point another uid, so that uid can be inserted; nil when a live or a provisioned one has it.
func (t *OrgTx) FreeContactPointUID(ctx context.Context, uid, newUID string) (*FreedContactPoint, error) {
	r, err := t.q.FreeContactPointUID(ctx, dbgen.FreeContactPointUIDParams{OrgID: pgUUID(t.org), Uid: uid, NewUid: newUID})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("store: free contact point uid: %w", err)
	}
	return &FreedContactPoint{ID: uuid.UUID(r.ID.Bytes), version: r.Version, fallbackGeneration: r.FallbackGeneration, receiverRevision: r.ReceiverRevision}, nil
}

// SetContactPointIntegrations writes the integrations of a contact point just created.
func (t *OrgTx) SetContactPointIntegrations(ctx context.Context, id uuid.UUID, integrations []byte) error {
	if err := t.q.SetContactPointIntegrations(ctx, dbgen.SetContactPointIntegrationsParams{Integrations: integrations, OrgID: pgUUID(t.org),
		ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: set contact point integrations: %w", err)
	}
	return nil
}

// UpdateContactPoint writes r's name, integrations, delivery, default, fallback and heartbeat flags
// and templates (nil: none) at version + 1.
func (t *OrgTx) UpdateContactPoint(ctx context.Context, r ContactPointRow) error {
	if err := t.q.UpdateContactPoint(ctx, dbgen.UpdateContactPointParams{Name: r.Name, Integrations: r.Integrations, Delivery: r.Delivery,
		IsDefault: r.IsDefault, IsFallback: r.IsFallback, IsHeartbeat: r.IsHeartbeat, Templates: r.Templates, OrgID: pgUUID(t.org),
		ID: pgUUID(r.ID)}); err != nil {
		return fmt.Errorf("store: update contact point: %w", err)
	}
	return nil
}

// SoftDeleteContactPoint sets deleted_at, clears is_default and moves the version.
func (t *OrgTx) SoftDeleteContactPoint(ctx context.Context, id uuid.UUID) error {
	if err := t.q.SoftDeleteContactPoint(ctx, dbgen.SoftDeleteContactPointParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: delete contact point: %w", err)
	}
	return nil
}

// PendingTestJob reports whether a test job of the integration is pending: not done, and
// unexpired or with an in_flight attempt row.
func (t *OrgTx) PendingTestJob(ctx context.Context, cp uuid.UUID, integration string) (bool, error) {
	ok, err := t.q.PendingTestJob(ctx, dbgen.PendingTestJobParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), IntegrationUid: integration})
	if err != nil {
		return false, fmt.Errorf("store: pending test job: %w", err)
	}
	return ok, nil
}

func optInt(v pgtype.Int8) *int64 {
	if !v.Valid {
		return nil
	}
	n := v.Int64
	return &n
}

func optString(v pgtype.Text) *string {
	if !v.Valid {
		return nil
	}
	s := v.String
	return &s
}

// DeliveryTestOutcome reads a job's status and its last attempt row; core.ErrNotFound when the
// job does not exist (not committed, or pruned).
func (t *OrgTx) DeliveryTestOutcome(ctx context.Context, job uuid.UUID) (TestOutcome, error) {
	j, err := t.q.DeliveryTestJob(ctx, dbgen.DeliveryTestJobParams{OrgID: pgUUID(t.org), ID: pgUUID(job)})
	if errors.Is(err, pgx.ErrNoRows) {
		return TestOutcome{}, core.ErrNotFound
	}
	if err != nil {
		return TestOutcome{}, fmt.Errorf("store: test job: %w", err)
	}
	out := TestOutcome{Status: j.Status, Done: j.Done, LastError: text(j.LastError), TokenClass: j.TokenClass, TokenReason: j.TokenReason}
	a, err := t.q.DeliveryTestAttempt(ctx, dbgen.DeliveryTestAttemptParams{OrgID: pgUUID(t.org), JobID: pgUUID(job)})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return out, nil
	case err != nil:
		return TestOutcome{}, fmt.Errorf("store: test attempt: %w", err)
	}
	out.Attempt = &TestAttempt{Status: a.Status, ResponseCode: optInt(a.ResponseCode), ContentType: optString(a.ResponseContentType),
		ResponseLength: optInt(a.ResponseLength), LatencyMs: optInt(a.LatencyMs), ErrorClass: optString(a.ErrorClass), Refusal: a.Reason}
	return out, nil
}

// optBytes is a text column read with COALESCE(…, ”): nil when empty (SQL NULL).
func optBytes(s string) []byte {
	if s == "" {
		return nil
	}
	return []byte(s)
}

// ContactPointRoleHolder is the live contact point that holds role, nil when none does (#764). Two
// writers of one role serialise on LockContactPointFlags, which the caller holds.
func (t *OrgTx) ContactPointRoleHolder(ctx context.Context, role core.ContactPointRole) (*core.ContactPointName, error) {
	r, err := t.q.ContactPointRoleHolder(ctx, dbgen.ContactPointRoleHolderParams{OrgID: pgUUID(t.org), Role: string(role)})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("store: contact point role holder: %w", err)
	}
	return &core.ContactPointName{UID: r.Uid, Name: r.Name}, nil
}

// ContactPointUIDTaken reports whether the organisation has a contact point uid, live or deleted
// (#801).
func (t *OrgTx) ContactPointUIDTaken(ctx context.Context, uid string) (bool, error) {
	taken, err := t.q.ContactPointUIDTaken(ctx, dbgen.ContactPointUIDTakenParams{OrgID: pgUUID(t.org), Uid: uid})
	if err != nil {
		return false, fmt.Errorf("store: contact point uid check: %w", err)
	}
	return taken, nil
}

// FallbackTaken takes the organisation's contact-point flag lock (a transaction-scoped advisory
// lock, #577) and reports whether a live contact point other than id is the fallback. Two writers
// that would both set the flag serialise on the lock; the second sees the first's row.
func (t *OrgTx) FallbackTaken(ctx context.Context, id uuid.UUID) (bool, error) {
	if err := t.q.LockContactPointFlags(ctx, pgUUID(t.org)); err != nil {
		return false, fmt.Errorf("store: contact point flag lock: %w", err)
	}
	taken, err := t.q.OtherFallback(ctx, dbgen.OtherFallbackParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if err != nil {
		return false, fmt.Errorf("store: fallback check: %w", err)
	}
	return taken, nil
}

// PruneHourCounts deletes the organisation's hourly delivery counts that began more than 8 days ago
// (#765).
func (t *OrgTx) PruneHourCounts(ctx context.Context) (int64, error) {
	n, err := t.q.PruneHourCounts(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: prune hour counts: %w", err)
	}
	return n, nil
}

// LastFailure is an integration's latest failed notification as the outcome trigger wrote it
// (#765): Class and Reason are the attempt's or the token request's tokens, or not_sent and one of
// the worker's fixed texts. Marked: its last notification failed.
type LastFailure struct {
	Integration, Kind, Class, Reason string
	Marked                           bool
	At                               time.Time
	Status                           *int64
}

// WeekRecord is what is stored of a contact point's last 7 days (#765): the counts and the latest
// failure of each integration that has one, removed ones included. Since is nil when the counts
// cover all 7 days.
type WeekRecord struct {
	Since    *time.Time
	Counts   map[string][2]int64 // by integration uid: sent, failed
	Failures []LastFailure
}

// ContactPointWeek reads the delivery record of a contact point.
func (t *OrgTx) ContactPointWeek(ctx context.Context, cp uuid.UUID) (WeekRecord, error) {
	out := WeekRecord{Counts: map[string][2]int64{}}
	counts, err := t.q.ContactPointWeek(ctx, dbgen.ContactPointWeekParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp)})
	if err != nil {
		return WeekRecord{}, fmt.Errorf("store: contact point week: %w", err)
	}
	for _, c := range counts {
		out.Counts[c.IntegrationUid] = [2]int64{c.Sent, c.Failed}
	}
	last, err := t.q.ContactPointLastFailures(ctx, dbgen.ContactPointLastFailuresParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp)})
	if err != nil {
		return WeekRecord{}, fmt.Errorf("store: contact point last failures: %w", err)
	}
	for _, f := range last {
		out.Failures = append(out.Failures, LastFailure{Integration: f.IntegrationUid, Kind: text(f.LastFailedKind), Class: text(f.LastFailedClass),
			Reason: text(f.LastFailedReason), Marked: f.LastFailed, At: f.LastFailedAt.Time, Status: optInt(f.LastFailedStatus)})
	}
	since, err := t.q.ContactPointCountsSince(ctx, dbgen.ContactPointCountsSinceParams{OrgID: pgUUID(t.org), ID: pgUUID(cp)})
	if err != nil {
		return WeekRecord{}, fmt.Errorf("store: contact point counts since: %w", err)
	}
	if since.Valid {
		out.Since = &since.Time
	}
	return out, nil
}

// LastFailedIntegrations are the integrations whose last notification failed within 7 days, uid to
// the kind it failed as, by contact point uid (#765): removed and disabled ones included.
func (t *OrgTx) LastFailedIntegrations(ctx context.Context) (map[string]map[string]string, error) {
	rows, err := t.q.LastFailedIntegrations(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: last failed integrations: %w", err)
	}
	out := map[string]map[string]string{}
	for _, r := range rows {
		if out[r.Uid] == nil {
			out[r.Uid] = map[string]string{}
		}
		out[r.Uid][r.IntegrationUid] = r.Kind
	}
	return out, nil
}
