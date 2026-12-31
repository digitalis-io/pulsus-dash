package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The delivery engine's statements (#572, T11 §4.6, §4.13.2, ADR-0074). Every method but
// Db.AlertingOrgIDs (db.go) runs in an organisation-bound transaction (RLS) and names org_id
// explicitly.

// NewDeliveryJob is one job to enqueue. ExpiresAt, when set, is expires_at (absolute: a test
// job's deadline, #600, since now() is the transaction's start); otherwise expires_at = now() +
// Lifetime.
type NewDeliveryJob struct {
	ID             uuid.UUID
	IdemKey        [32]byte
	ContactPointID uuid.UUID
	IntegrationUID string
	IntegrationIdx int16
	// IntegrationKind is the integration's kind at enqueue (#574): a job is never sent by another
	// kind's notifier.
	IntegrationKind string
	Kind            string // notification | test
	MaxAttempts     int64
	TimeoutMs       int64
	Lifetime        time.Duration
	ExpiresAt       time.Time
	Fencing         int64
	Payload         []byte
	// SendAt parks a heartbeat send (#645): claimed from SendAt, expiring at ExpiresAt, its due_at
	// past ExpiresAt so an older worker never claims it before it expired.
	SendAt time.Time
	// DigestDue marks a digest job (#633, §4.7): due_at and expires_at stay 'infinity' (never
	// claimed by a schema-21 worker), digest_due_at is now() and the first claim sets expires_at
	// from Lifetime, stored as digest_lifetime.
	DigestDue bool
	// LineageID is an owner-of-origin group's lineage (#703): the job is gated (the database keeps
	// it from an older worker's claim) and refused at the send gate once the lineage is superseded.
	LineageID *uuid.UUID
	// OrderKey is the job's order lane (#754, #772), nil for an unordered job: its order_seq is taken at
	// the insert, under the caller's group lock.
	OrderKey []byte
	// AfterMute: the message tells only alerts that come out of a mute (ADR-0098), so it is claimed after those of new alerts.
	AfterMute bool
}

// ClaimedJob is a job this worker claimed. Lost is true when the job's previous claim expired.
// Converted is true when this claim's MarkLostUnknown turned that claim's send mark into an unknown
// row. Marked is true when an unknown outcome waits for its decision: converted now, or converted
// by an earlier claimant that died before deciding (delivery_jobs.unknown_pending). DBNow is
// Postgres's clock_timestamp() while the claim statement ran.
type ClaimedJob struct {
	ID             uuid.UUID
	IdemKey        [32]byte
	ContactPointID uuid.UUID
	IntegrationUID string
	IntegrationIdx int16
	// IntegrationKind is the kind the job was enqueued for ("webhook" for a row an older writer
	// enqueued, the column's default).
	IntegrationKind string
	Kind            string
	DueAt           time.Time
	Attempt         int64
	MaxAttempts     int64
	LostResends     int64
	TimeoutMs       int64
	ExpiresAt       time.Time
	Body            []byte
	BodyHash        []byte
	ClaimToken      int64
	Fencing         int64
	Payload         []byte
	CreatedAt       time.Time
	Lost, Marked    bool
	Converted       bool
	DBNow           time.Time
	// SendAt is a parked job's send time (#645); nil otherwise.
	SendAt *time.Time
	// Local is the local monotonic instant taken inside the claim transaction just before the
	// claim statement was sent: the anchor of every local deadline derived from expires_at − DBNow
	// (#600, #645). The wait for a connection and BEGIN come before it.
	Local time.Time
	// LineageID is an owner-of-origin job's lineage (#703), nil otherwise; Gated is a gated row
	// (gate_due_at set: an owner job, or a digest job with an owner member).
	LineageID *uuid.UUID
	Gated     bool
	// The credential requests' and known-unsent marks' accounting (#602, ADR-0085): failed token
	// requests so far, receiver attempts refused before the wire (not_sent), and whether a lost
	// receiver mark is still unresolved (set by MarkLostUnknown, cleared by a known receiver
	// outcome).
	TokenAttempts   int64
	NotSentAttempts int64
	ReceiverUnknown bool
	// OrderKey and OrderSeq are the job's order lane and place (#754); nil for an unordered job.
	OrderKey []byte
	OrderSeq *int64
	// LastError is what the job's last hold, retry or token request left, "" for none (#765).
	LastError string
	// AfterMute is NewDeliveryJob.AfterMute as it was at the claim.
	AfterMute bool
}

// TokenFailure is a failed token request as the job keeps it (#602): the token endpoint's status
// (0: not reached), the class and the reason. Never the request, the answer or a secret.
type TokenFailure struct {
	Status        int
	Class, Reason string
}

// TokenRetry records a failed token request on the claimed job and makes it due after wait, in
// one statement fenced by the claim token (ADR-0085 §1); 0 rows: the claim is no longer token's.
func (t *OrgTx) TokenRetry(ctx context.Context, id uuid.UUID, token int64, wait time.Duration, lastErr string, f TokenFailure) (int64, error) {
	n, err := t.q.TokenRetry(ctx, dbgen.TokenRetryParams{WaitMs: max(wait, 0).Milliseconds(), LastError: optText(lastErr),
		TokenStatus: tokenStatus(f.Status), TokenClass: optText(f.Class), TokenReason: optText(f.Reason), OrgID: pgUUID(t.org), ID: pgUUID(id),
		Token: token})
	if err != nil {
		return 0, fmt.Errorf("store: token retry: %w", err)
	}
	return n, nil
}

// TokenFail records a failed token request and finishes the job with status (failed or expired),
// fenced by the claim token; 0 rows: the claim is no longer token's.
func (t *OrgTx) TokenFail(ctx context.Context, id uuid.UUID, token int64, status, lastErr string, f TokenFailure) (int64, error) {
	n, err := t.q.TokenFail(ctx, dbgen.TokenFailParams{Status: status, LastError: optText(lastErr), TokenStatus: tokenStatus(f.Status),
		TokenClass: optText(f.Class), TokenReason: optText(f.Reason), OrgID: pgUUID(t.org), ID: pgUUID(id), Token: token})
	if err != nil {
		return 0, fmt.Errorf("store: token fail: %w", err)
	}
	return n, nil
}

// tokenStatus is the token endpoint's status as stored: NULL when it was not reached.
func tokenStatus(code int) pgtype.Int4 {
	return pgtype.Int4{Int32: int32(min(max(code, 0), 999)), Valid: code > 0} // #nosec G115 -- bounded above
}

// MarkNotSent closes the claim's in_flight attempt row as known unsent (error_class not_sent,
// rowStatus, no latency) and counts it in not_sent_attempts, fenced by the claim token
// (ADR-0085 §4); receiver_unknown is left as it is. 0 rows: the claim is no longer token's, and
// nothing was written.
func (t *OrgTx) MarkNotSent(ctx context.Context, id uuid.UUID, token, attempt int64, rowStatus, msg string) (int64, error) {
	n, err := t.q.CountNotSent(ctx, dbgen.CountNotSentParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Token: token})
	if err != nil {
		return 0, fmt.Errorf("store: count not sent: %w", err)
	}
	if n == 0 {
		return 0, nil
	}
	if _, err := t.FinishAttempt(ctx, id, attempt, AttemptOutcome{Unsent: true, Status: rowStatus, Error: msg, ErrorClass: "not_sent"}); err != nil {
		return 0, err
	}
	return n, nil
}

// DeliveryAttempt is a notification_deliveries row to insert: a send mark (MarkSendStarted) or a
// decision row (InsertDeliveryDecision, attempt 0). Empty strings are NULL.
type DeliveryAttempt struct {
	JobID           uuid.UUID
	Status          string
	Reason          string
	Error           string
	ErrorClass      string
	ContactPointID  uuid.UUID
	IntegrationIdx  int16
	IntegrationKind string
	GroupKey        []byte
	RouteID         string
	RoutePath       []string
	PayloadHash     []byte
	Fencing         int64
	// SendSeq is a push attempt's send sequence (#662, NextPushSendSeq); 0 is NULL.
	SendSeq int64
	// RuleID and LabelsHash name the alert of an alert-level decision row (an inhibition, #635);
	// zero is NULL.
	RuleID     uuid.UUID
	LabelsHash []byte
}

// AttemptOutcome is the outcome FinishAttempt writes. Without Answered, response_code,
// response_content_type and response_length stay NULL. Unsent (an attempt closed without its
// send, #600) leaves latency_ms NULL: latency is kept only for a started send. Empty strings are
// NULL.
type AttemptOutcome struct {
	Unsent         bool
	Status         string
	Answered       bool
	ResponseCode   int
	ContentType    string
	ResponseLength int64
	LatencyMs      int64
	Error          string
	ErrorClass     string
	Refusal        string // the refusal reason, kept in the row's reason (#615), or a ticket's (#757); "" for none
}

// ContactPointRow is a contact_points row. Integrations and Delivery are JSON.
type ContactPointRow struct {
	ID           uuid.UUID
	UID          string
	Name         string
	Integrations []byte
	Delivery     []byte
	IsDefault    bool
	IsFallback   bool
	IsHeartbeat  bool
	Version      int64
	ManagedBy    *string
	CreatedAt    time.Time
	UpdatedAt    time.Time
	DeletedAt    *time.Time
	// Templates is the canonical {"title"?, "text"?} overrides, nil for the defaults (#573).
	Templates []byte
}

func optText(s string) pgtype.Text { return pgtype.Text{String: s, Valid: s != ""} }

func ts(t time.Time) pgtype.Timestamptz { return pgtype.Timestamptz{Time: t, Valid: true} }

// EnqueueDeliveryJobs inserts jobs (due now, expires_at = ExpiresAt or now() + Lifetime) ON CONFLICT (org_id,
// idem_key) DO NOTHING and notifies dash_delivery_jobs; it returns the number inserted. Every job
// names its integration kind (#574).
func (t *OrgTx) EnqueueDeliveryJobs(ctx context.Context, jobs []NewDeliveryJob) (int64, error) {
	if len(jobs) == 0 {
		return 0, nil
	}
	for _, j := range jobs {
		if j.IntegrationKind == "" {
			return 0, errors.New("store: a delivery job without its integration kind")
		}
	}
	p := dbgen.EnqueueDeliveryJobsParams{OrgID: pgUUID(t.org)}
	for _, j := range jobs {
		p.Ids = append(p.Ids, pgUUID(j.ID))
		p.IdemKeys = append(p.IdemKeys, j.IdemKey[:])
		p.ContactPoints = append(p.ContactPoints, pgUUID(j.ContactPointID))
		p.IntegrationUids = append(p.IntegrationUids, j.IntegrationUID)
		p.IntegrationIdxs = append(p.IntegrationIdxs, j.IntegrationIdx)
		p.IntegrationKinds = append(p.IntegrationKinds, j.IntegrationKind)
		p.Kinds = append(p.Kinds, j.Kind)
		p.MaxAttempts = append(p.MaxAttempts, j.MaxAttempts)
		p.TimeoutsMs = append(p.TimeoutsMs, j.TimeoutMs)
		p.LifetimesMs = append(p.LifetimesMs, j.Lifetime.Milliseconds())
		p.ExpiresAts = append(p.ExpiresAts, pgtype.Timestamptz{Time: j.ExpiresAt, Valid: !j.ExpiresAt.IsZero()})
		p.Fencings = append(p.Fencings, j.Fencing)
		p.Payloads = append(p.Payloads, string(j.Payload))
		p.Digests = append(p.Digests, j.DigestDue)
		p.Lineages = append(p.Lineages, optUUID(j.LineageID))
		p.OrderKeys = append(p.OrderKeys, j.OrderKey)
		p.AfterMutes = append(p.AfterMutes, j.AfterMute)
	}
	n, err := t.q.EnqueueDeliveryJobs(ctx, p)
	if err != nil {
		return 0, fmt.Errorf("store: enqueue delivery jobs: %w", err)
	}
	if n > 0 {
		if err := t.q.NotifyDeliveryJobs(ctx); err != nil {
			return 0, fmt.Errorf("store: notify delivery jobs: %w", err)
		}
	}
	return n, nil
}

// ClaimOrder is how a claim keeps the order of a lane (#772): LatestKinds never wait at the claim
// (#754); another kind's job waits for the earlier unfinished jobs of its lane, except those not due
// within PassAfter.
type ClaimOrder struct {
	LatestKinds []string // nil is sent as an empty array
	PassAfter   time.Duration
	// AfterMute is the most jobs to claim, once the others are, that only tell alerts after a mute (ADR-0098).
	AfterMute int
}

// DisableJIT turns just-in-time compilation off for the rest of the transaction.
func (t *OrgTx) DisableJIT(ctx context.Context) error {
	if err := t.q.DisableJIT(ctx); err != nil {
		return fmt.Errorf("store: disable jit: %w", err)
	}
	return nil
}

// ClaimDeliveryJobs claims at most n due jobs for worker (FOR UPDATE SKIP LOCKED; claim_token + 1;
// a claim of 3·timeout + 10 s) in the order o of their lanes, then runs MarkLostUnknown for each job whose previous claim
// expired and records whether that claim had written a send mark (Marked). The AfterMute jobs come last, and at most o.AfterMute of them.
func (t *OrgTx) ClaimDeliveryJobs(ctx context.Context, worker uuid.UUID, n int, o ClaimOrder) ([]ClaimedJob, error) {
	if err := t.q.DisableJIT(ctx); err != nil {
		return nil, fmt.Errorf("store: claim delivery jobs: %w", err)
	}
	out, err := t.claimJobs(ctx, worker, n, o, false)
	if left := min(n-len(out), o.AfterMute); err == nil && left > 0 {
		var marked []ClaimedJob
		marked, err = t.claimJobs(ctx, worker, left, o, true)
		out = append(out, marked...)
	}
	if err != nil {
		return nil, err
	}
	return out, nil
}

// claimJobs claims at most n due jobs that are AfterMute, or not.
func (t *OrgTx) claimJobs(ctx context.Context, worker uuid.UUID, n int, o ClaimOrder, afterMute bool) ([]ClaimedJob, error) {
	// The local anchor is taken after the connection and BEGIN, just before the claim statement is
	// sent; db_now is clock_timestamp() while the statement runs, so db_now ≥ local in real time
	// and every delay after local only shortens local + (expires_at − db_now) (#645 §4.3).
	latest := o.LatestKinds
	if latest == nil {
		latest = []string{}
	}
	local := time.Now()
	rows, err := t.q.ClaimDeliveryJobs(ctx, dbgen.ClaimDeliveryJobsParams{Worker: pgUUID(worker), OrgID: pgUUID(t.org), N: int32(min(n, 1024)), // #nosec G115 -- bounded above
		LatestKinds: latest, PassMs: o.PassAfter.Milliseconds(), AfterMute: afterMute})
	if err != nil {
		return nil, fmt.Errorf("store: claim delivery jobs: %w", err)
	}
	out := make([]ClaimedJob, 0, len(rows))
	for _, r := range rows {
		j := ClaimedJob{ID: uuid.UUID(r.ID.Bytes), ContactPointID: uuid.UUID(r.ContactPointID.Bytes), IntegrationUID: r.IntegrationUid,
			IntegrationIdx: r.IntegrationIdx, IntegrationKind: r.IntegrationKind, Kind: r.Kind, DueAt: r.DueAt.Time, Attempt: r.Attempt, MaxAttempts: r.MaxAttempts,
			LostResends: r.LostResends, TimeoutMs: r.TimeoutMs, ExpiresAt: r.ExpiresAt.Time, Body: r.Body, BodyHash: r.BodyHash,
			ClaimToken: r.ClaimToken, Fencing: r.Fencing, Payload: []byte(r.Payload), CreatedAt: r.CreatedAt.Time, Lost: r.Lost,
			Marked: r.UnknownPending, DBNow: r.DbNow.Time, Local: local, LineageID: uuidPtr(r.LineageID), Gated: r.Gated,
			TokenAttempts: r.TokenAttempts, NotSentAttempts: r.NotSentAttempts, ReceiverUnknown: r.ReceiverUnknown, OrderKey: r.OrderKey, LastError: r.LastError,
			AfterMute: r.AfterMute}
		if r.OrderSeq.Valid {
			s := r.OrderSeq.Int64
			j.OrderSeq = &s
		}
		if r.SendAt.Valid {
			at := r.SendAt.Time
			j.SendAt = &at
		}
		copy(j.IdemKey[:], r.IdemKey)
		if j.Lost {
			if j.Converted, err = t.MarkLostUnknown(ctx, j.ID); err != nil {
				return nil, err
			}
			if j.Converted {
				j.LostResends++
				j.Marked, j.ReceiverUnknown = true, true
			}
		}
		out = append(out, j)
	}
	return out, nil
}

// MarkLostUnknown turns the job's in_flight attempt row into unknown (class lost) and, when there
// was one, counts a lost resend, sets unknown_pending until a finaliser decides the job and sets
// receiver_unknown until a known receiver outcome (#602). It reports whether a row was converted.
func (t *OrgTx) MarkLostUnknown(ctx context.Context, job uuid.UUID) (bool, error) {
	n, err := t.q.MarkLostUnknown(ctx, dbgen.MarkLostUnknownParams{OrgID: pgUUID(t.org), JobID: pgUUID(job)})
	if err != nil {
		return false, fmt.Errorf("store: mark lost attempt: %w", err)
	}
	if n == 0 {
		return false, nil
	}
	if err := t.q.CountLostResend(ctx, dbgen.CountLostResendParams{OrgID: pgUUID(t.org), ID: pgUUID(job)}); err != nil {
		return false, fmt.Errorf("store: count lost resend: %w", err)
	}
	return true, nil
}

// SetDeliveryJobBody stores the rendered body and its template fallback code ("": none, #573)
// while the claim is token's and no body is stored; 0 rows means the job was taken over (or
// already has a body). Every delivery row of the job copies the fallback (migration 15's
// trigger, whichever binary inserts the row).
func (t *OrgTx) SetDeliveryJobBody(ctx context.Context, id uuid.UUID, token int64, body []byte, hash [32]byte, fallback string) (int64, error) {
	return t.SetDeliveryJobBodyPayload(ctx, id, token, body, hash, fallback, nil)
}

// SetDeliveryJobBodyPayload is SetDeliveryJobBody that also replaces the stored payload when
// payload is not nil: a digest's freeze persists the members it kept (#703), so its retries send
// and pause-check the same notification.
func (t *OrgTx) SetDeliveryJobBodyPayload(ctx context.Context, id uuid.UUID, token int64, body []byte, hash [32]byte, fallback string,
	payload []byte) (int64, error) {
	n, err := t.q.SetDeliveryJobBody(ctx, dbgen.SetDeliveryJobBodyParams{Body: body, BodyHash: hash[:], TemplateFallback: optText(fallback),
		Payload: pgtype.Text{String: string(payload), Valid: payload != nil}, OrgID: pgUUID(t.org), ID: pgUUID(id), Token: token})
	if err != nil {
		return 0, fmt.Errorf("store: set delivery body: %w", err)
	}
	return n, nil
}

func (t *OrgTx) insertDelivery(ctx context.Context, attempt int64, a DeliveryAttempt) error {
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("store: delivery row id: %w", err)
	}
	p := dbgen.InsertDeliveryParams{OrgID: pgUUID(t.org), ID: pgUUID(id), GroupKey: a.GroupKey, RouteID: a.RouteID, RoutePath: a.RoutePath,
		IntegrationKind: optText(a.IntegrationKind), Attempt: attempt, Status: a.Status, Reason: optText(a.Reason),
		PayloadHash: a.PayloadHash, Error: optText(a.Error), ErrorClass: optText(a.ErrorClass), Fencing: a.Fencing,
		IntegrationIdx: pgtype.Int2{Int16: a.IntegrationIdx, Valid: true}, SendSeq: pgtype.Int8{Int64: a.SendSeq, Valid: a.SendSeq != 0}}
	if p.GroupKey == nil {
		p.GroupKey = []byte{}
	}
	if p.RoutePath == nil {
		p.RoutePath = []string{}
	}
	if a.ContactPointID != uuid.Nil {
		p.ContactPointID = pgUUID(a.ContactPointID)
	}
	if a.JobID != uuid.Nil {
		p.JobID = pgUUID(a.JobID)
	}
	if a.RuleID != uuid.Nil {
		p.RuleID = pgUUID(a.RuleID)
	}
	p.LabelsHash = a.LabelsHash
	if err := t.q.InsertDelivery(ctx, p); err != nil {
		return fmt.Errorf("store: insert delivery row: %w", err)
	}
	return nil
}

// SetLockTimeout bounds every lock wait of the rest of the transaction to d (at least 1 ms):
// lock_timeout, transaction-local.
func (t *OrgTx) SetLockTimeout(ctx context.Context, d time.Duration) error {
	ms := max(d.Milliseconds(), 1)
	if _, err := t.tx.Exec(ctx, "SELECT set_config('lock_timeout', $1, true)", fmt.Sprintf("%dms", ms)); err != nil {
		return fmt.Errorf("store: lock timeout: %w", err)
	}
	return nil
}

// MarkSendStarted writes the send mark: attempt + 1 under the claim token (the job row's lock
// serialises the numbers), then the in_flight attempt row with that number. ok is false, writing
// nothing, when the claim is no longer token's.
func (t *OrgTx) MarkSendStarted(ctx context.Context, id uuid.UUID, token int64, a DeliveryAttempt) (int64, bool, error) {
	attempt, err := t.q.BumpAttempt(ctx, dbgen.BumpAttemptParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Token: token})
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("store: mark send started: %w", err)
	}
	a.JobID, a.Status = id, "in_flight"
	if err := t.insertDelivery(ctx, attempt, a); err != nil {
		return 0, false, err
	}
	return attempt, true, nil
}

// InFlightAttempt returns the attempt number of the claim's in_flight row of a job, if a send
// mark with that claim token committed.
func (t *OrgTx) InFlightAttempt(ctx context.Context, job uuid.UUID, token int64) (int64, bool, error) {
	n, err := t.q.InFlightAttempt(ctx, dbgen.InFlightAttemptParams{OrgID: pgUUID(t.org), JobID: pgUUID(job), Fencing: token})
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("store: in-flight attempt: %w", err)
	}
	return n, true, nil
}

// ShareContactPoint takes the contact point's row FOR SHARE until COMMIT (#790): before a job's row, when the
// transaction then inserts a job of it, so that it never waits for a save that waits for the job.
func (t *OrgTx) ShareContactPoint(ctx context.Context, id uuid.UUID) error {
	if _, err := t.q.ShareContactPoint(ctx, dbgen.ShareContactPointParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: share contact point: %w", err)
	}
	return nil
}

// LockDeliveryJob locks the job row (FOR UPDATE): a finalise takes it before the attempt row, the
// order of the claim, which locks the job and then converts its attempt row.
func (t *OrgTx) LockDeliveryJob(ctx context.Context, id uuid.UUID) error {
	if _, err := t.q.LockDeliveryJob(ctx, dbgen.LockDeliveryJobParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: lock delivery job: %w", err)
	}
	return nil
}

// LockClaimedJob locks the claimed job row (FOR UPDATE) while the claim is token's and reports
// whether it did (#602: the credential's margin is checked under the lock the mark then holds).
func (t *OrgTx) LockClaimedJob(ctx context.Context, id uuid.UUID, token int64) (bool, error) {
	n, err := t.q.LockClaimedJob(ctx, dbgen.LockClaimedJobParams{OrgID: pgUUID(t.org), ID: pgUUID(id), ClaimToken: token})
	if err != nil {
		return false, fmt.Errorf("store: lock claimed job: %w", err)
	}
	return n > 0, nil
}

// FinishAttempt writes an attempt's outcome on its in_flight or unknown row (a late result of a
// paused worker updates its own row). A sent attempt's outcome clears the job's receiver_unknown
// unless a newer attempt's outcome is still unknown (#602).
func (t *OrgTx) FinishAttempt(ctx context.Context, job uuid.UUID, attempt int64, o AttemptOutcome) (int64, error) {
	p := dbgen.FinishAttemptParams{Status: o.Status, LatencyMs: pgtype.Int8{Int64: o.LatencyMs, Valid: !o.Unsent}, Error: optText(o.Error),
		ErrorClass: optText(o.ErrorClass), Reason: optText(o.Refusal), OrgID: pgUUID(t.org), JobID: pgUUID(job), Attempt: attempt}
	if o.Answered {
		p.ResponseCode = pgtype.Int8{Int64: int64(o.ResponseCode), Valid: true}
		p.ResponseContentType = optText(o.ContentType)
		p.ResponseLength = pgtype.Int8{Int64: o.ResponseLength, Valid: true}
	}
	n, err := t.q.FinishAttempt(ctx, p)
	if err != nil {
		return 0, fmt.Errorf("store: finish attempt: %w", err)
	}
	if n > 0 && !o.Unsent && o.Status != "unknown" {
		// A known receiver outcome resolves a lost mark (#602, ADR-0085 §3); a not_sent or
		// unsent close never does.
		if err := t.q.ClearReceiverUnknown(ctx, dbgen.ClearReceiverUnknownParams{OrgID: pgUUID(t.org), ID: pgUUID(job), Attempt: attempt}); err != nil {
			return 0, fmt.Errorf("store: clear receiver unknown: %w", err)
		}
	}
	return n, nil
}

// FinishDeliveryJob ends the job (delivered, failed or expired) under the claim token; 0 rows
// means the job was taken over or already finished.
func (t *OrgTx) FinishDeliveryJob(ctx context.Context, id uuid.UUID, token int64, status, lastErr string) (int64, error) {
	n, err := t.q.FinishDeliveryJob(ctx, dbgen.FinishDeliveryJobParams{Status: status, LastError: optText(lastErr), OrgID: pgUUID(t.org),
		ID: pgUUID(id), Token: token})
	if err != nil {
		return 0, fmt.Errorf("store: finish delivery job: %w", err)
	}
	return n, nil
}

// NoteDeliveryJobError sets a claimed job's last_error and nothing else (#765).
func (t *OrgTx) NoteDeliveryJobError(ctx context.Context, id uuid.UUID, token int64, lastErr string) error {
	if err := t.q.NoteDeliveryJobError(ctx, dbgen.NoteDeliveryJobErrorParams{LastError: optText(lastErr), OrgID: pgUUID(t.org), ID: pgUUID(id), Token: token}); err != nil {
		return fmt.Errorf("store: note delivery job error: %w", err)
	}
	return nil
}

// RetryDeliveryJob makes the job due again after wait and ends the claim, under the claim token.
func (t *OrgTx) RetryDeliveryJob(ctx context.Context, id uuid.UUID, token int64, wait time.Duration, lastErr string) (int64, error) {
	n, err := t.q.RetryDeliveryJob(ctx, dbgen.RetryDeliveryJobParams{WaitMs: max(wait, 0).Milliseconds(), LastError: optText(lastErr),
		OrgID: pgUUID(t.org), ID: pgUUID(id), Token: token})
	if err != nil {
		return 0, fmt.Errorf("store: retry delivery job: %w", err)
	}
	return n, nil
}

// HoldDeliveryJob defers a claimed job of a paused rule (#616): due after wait, but never after its
// expires_at; 0 rows when the token no longer matches or the job is at or past expires_at on the
// database clock.
func (t *OrgTx) HoldDeliveryJob(ctx context.Context, id uuid.UUID, token int64, wait time.Duration, lastErr string) (int64, error) {
	n, err := t.q.HoldDeliveryJob(ctx, dbgen.HoldDeliveryJobParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Token: token,
		WaitMs: wait.Milliseconds(), LastError: optText(lastErr)})
	if err != nil {
		return 0, fmt.Errorf("store: hold delivery job: %w", err)
	}
	return n, nil
}

// NewWaitsForToken reports whether a job that isn't AfterMute waits with the last_error token and is due within a second: one of the integration when own is set, or of an
// integration with the host ("" none).
func (t *OrgTx) NewWaitsForToken(ctx context.Context, cp uuid.UUID, integration string, own bool, host, token string) (bool, error) {
	waits, err := t.q.NewWaitsForToken(ctx, dbgen.NewWaitsForTokenParams{OrgID: pgUUID(t.org), Token: token, Own: own, ContactPointID: pgUUID(cp),
		IntegrationUid: integration, Host: host})
	if err != nil {
		return false, fmt.Errorf("store: jobs that wait for a token: %w", err)
	}
	return waits, nil
}

// ReleaseDeliveryJob ends the claim without an attempt (the job is due again at once).
func (t *OrgTx) ReleaseDeliveryJob(ctx context.Context, id uuid.UUID, token int64) (int64, error) {
	n, err := t.q.ReleaseDeliveryJob(ctx, dbgen.ReleaseDeliveryJobParams{OrgID: pgUUID(t.org), ID: pgUUID(id), ClaimToken: token})
	if err != nil {
		return 0, fmt.Errorf("store: release delivery job: %w", err)
	}
	return n, nil
}

// InsertDeliveryDecision inserts a decision row (attempt 0), for example an expired job.
func (t *OrgTx) InsertDeliveryDecision(ctx context.Context, d DeliveryAttempt) error {
	return t.insertDelivery(ctx, 0, d)
}

// DeliveryOutcomeCounts counts a contact point's rows since by their final status (in_flight
// excluded), test sends included: the raw counts of the shared DeliveryOutcomes query.
func (t *OrgTx) DeliveryOutcomeCounts(ctx context.Context, cp uuid.UUID, since time.Time) (map[string]int64, error) {
	all, err := t.deliveryOutcomes(ctx, &cp, since)
	if err != nil {
		return nil, err
	}
	o := all[cp]
	out := make(map[string]int64, len(o.Sends)+len(o.Tests))
	for _, m := range []map[string]core.OutcomeCount{o.Sends, o.Tests} {
		for st, c := range m {
			out[st] += c.N
		}
	}
	return out, nil
}

// DeliveryOutcomes reads every contact point's rows since by final status (in_flight excluded),
// with the newest row's time: core.DeliveryHealth's input (T16-016). Contact points with no row
// are absent.
func (t *OrgTx) DeliveryOutcomes(ctx context.Context, since time.Time) (map[uuid.UUID]core.DeliveryOutcomes, error) {
	return t.deliveryOutcomes(ctx, nil, since)
}

func (t *OrgTx) deliveryOutcomes(ctx context.Context, cp *uuid.UUID, since time.Time) (map[uuid.UUID]core.DeliveryOutcomes, error) {
	p := dbgen.DeliveryOutcomesParams{OrgID: pgUUID(t.org), At: ts(since)}
	if cp != nil {
		p.ContactPointID = pgUUID(*cp)
	}
	rows, err := t.q.DeliveryOutcomes(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: delivery outcomes: %w", err)
	}
	out := map[uuid.UUID]core.DeliveryOutcomes{}
	for _, r := range rows {
		id := uuid.UUID(r.ContactPointID.Bytes)
		o := out[id]
		m := &o.Sends
		if r.Test {
			m = &o.Tests
		}
		if *m == nil {
			*m = map[string]core.OutcomeCount{}
		}
		(*m)[r.Status] = core.OutcomeCount{N: r.N, Last: pgTime(r.LastAt)}
		if !r.Test {
			o.Unsent += r.Unsent
		}
		out[id] = o
	}
	return out, nil
}

// ContactPointHealth is the contact point's health since since (T16-016, #615): its rows from the
// shared DeliveryOutcomes query and, when its newest finished notification row (test sends left
// out) carries a refusal reason, that reason and the row's time.
func (t *OrgTx) ContactPointHealth(ctx context.Context, cp uuid.UUID, since time.Time) (core.ContactPointHealth, error) {
	all, err := t.deliveryOutcomes(ctx, &cp, since)
	if err != nil {
		return core.ContactPointHealth{}, err
	}
	h := core.ContactPointHealth{Outcomes: all[cp]}
	r, err := t.q.ContactPointLatest(ctx, dbgen.ContactPointLatestParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), At: ts(since)})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return h, nil
	case err != nil:
		return core.ContactPointHealth{}, fmt.Errorf("store: contact point latest delivery: %w", err)
	}
	if core.ValidRefusal(r.Reason) {
		at := r.At.Time.UTC()
		h.Reason, h.ReasonAt = core.DeliveryRefusal(r.Reason), &at
	}
	return h, nil
}

// ContactPointByID reads a live contact point; core.ErrNotFound when absent or deleted.
func (t *OrgTx) ContactPointByID(ctx context.Context, id uuid.UUID) (ContactPointRow, error) {
	r, err := t.q.ContactPointByID(ctx, dbgen.ContactPointByIDParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if errors.Is(err, pgx.ErrNoRows) {
		return ContactPointRow{}, core.ErrNotFound
	}
	if err != nil {
		return ContactPointRow{}, fmt.Errorf("store: contact point: %w", err)
	}
	out := ContactPointRow{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Name: r.Name, Integrations: []byte(r.Integrations), Delivery: []byte(r.Delivery),
		IsDefault: r.IsDefault, IsFallback: r.IsFallback, Version: r.Version, CreatedAt: r.CreatedAt.Time, UpdatedAt: r.UpdatedAt.Time,
		Templates: optBytes(r.Templates)}
	if r.ManagedBy.Valid {
		m := r.ManagedBy.String
		out.ManagedBy = &m
	}
	return out, nil
}

// InsertContactPoint inserts a contact point (the itests; the contact-point API is #600).
func (t *OrgTx) InsertContactPoint(ctx context.Context, r ContactPointRow) error {
	p := dbgen.InsertContactPointParams{OrgID: pgUUID(t.org), ID: pgUUID(r.ID), Uid: r.UID, Name: r.Name, Integrations: r.Integrations,
		Delivery: r.Delivery, IsDefault: r.IsDefault, IsFallback: r.IsFallback, Version: r.Version, CreatedAt: ts(r.CreatedAt),
		UpdatedAt: ts(r.UpdatedAt), Templates: r.Templates}
	if r.ManagedBy != nil {
		p.ManagedBy = pgtype.Text{String: *r.ManagedBy, Valid: true}
	}
	if err := t.q.InsertContactPoint(ctx, p); err != nil {
		return fmt.Errorf("store: insert contact point: %w", err)
	}
	if r.IsHeartbeat {
		if err := t.q.SetContactPointHeartbeat(ctx, dbgen.SetContactPointHeartbeatParams{OrgID: pgUUID(t.org), ID: pgUUID(r.ID)}); err != nil {
			return fmt.Errorf("store: flag heartbeat contact point: %w", err)
		}
	}
	return nil
}

// DeliveryJobsStats returns the organisation's pending jobs and the oldest due time among them
// (nil when none).
func (t *OrgTx) DeliveryJobsStats(ctx context.Context) (int64, *time.Time, error) {
	r, err := t.q.DeliveryJobsStats(ctx, pgUUID(t.org))
	if err != nil {
		return 0, nil, fmt.Errorf("store: delivery job stats: %w", err)
	}
	if !r.OldestDue.Valid {
		return r.Pending, nil, nil
	}
	at := r.OldestDue.Time
	return r.Pending, &at, nil
}

// PruneDeliveryJobs deletes at most 10 000 jobs finished more than keep ago.
func (t *OrgTx) PruneDeliveryJobs(ctx context.Context, keep time.Duration) (int64, error) {
	n, err := t.q.PruneDeliveryJobs(ctx, dbgen.PruneDeliveryJobsParams{OrgID: pgUUID(t.org), KeepS: int64(keep / time.Second)})
	if err != nil {
		return 0, fmt.Errorf("store: prune delivery jobs: %w", err)
	}
	return n, nil
}

// UpsertDeliveryDeferral records that the job's redaction policy could not be read (#604 §4): it
// moves the job's one retrying redaction_unavailable decision row (attempt 0) to now with errText,
// or inserts it from d when the job has none. One row per job, refreshed on every failure, so the
// health window counts it while reads fail.
func (t *OrgTx) UpsertDeliveryDeferral(ctx context.Context, d DeliveryAttempt, errText string) error {
	n, err := t.q.RefreshDeliveryDeferral(ctx, dbgen.RefreshDeliveryDeferralParams{Error: optText(errText), OrgID: pgUUID(t.org),
		JobID: pgUUID(d.JobID)})
	if err != nil {
		return fmt.Errorf("store: refresh delivery deferral: %w", err)
	}
	if n > 0 {
		return nil
	}
	d.Status, d.ErrorClass, d.Error = "retrying", "redaction_unavailable", errText
	return t.insertDelivery(ctx, 0, d)
}

// RecoverDeliveryDeferral marks the job's redaction_unavailable row, if any, with errText once a
// render succeeds; it is no longer refreshed, so it leaves the health window.
func (t *OrgTx) RecoverDeliveryDeferral(ctx context.Context, job uuid.UUID, errText string) error {
	if _, err := t.q.RecoverDeliveryDeferral(ctx, dbgen.RecoverDeliveryDeferralParams{Error: optText(errText), OrgID: pgUUID(t.org),
		JobID: pgUUID(job)}); err != nil {
		return fmt.Errorf("store: recover delivery deferral: %w", err)
	}
	return nil
}

// LockOrderLane serialises the marks of one order lane until COMMIT (#754).
func (t *OrgTx) LockOrderLane(ctx context.Context, key []byte) error {
	if err := t.q.LockOrderLane(ctx, dbgen.LockOrderLaneParams{OrgID: pgUUID(t.org), OrderKey: key}); err != nil {
		return fmt.Errorf("store: lock order lane: %w", err)
	}
	return nil
}

// OrderLane is a job's view of its order lane: whether a newer job exists and whether one was
// delivered, and until when an earlier and a newer one are in flight (nil: none), on the database
// clock (Now).
type OrderLane struct {
	Newer, NewerDelivered             bool
	InFlightUntil, NewerInFlightUntil *time.Time
	Now                               time.Time
}

// OrderLaneState reads the job's lane at its place seq (#754).
func (t *OrgTx) OrderLaneState(ctx context.Context, key []byte, seq int64) (OrderLane, error) {
	r, err := t.q.OrderLaneState(ctx, dbgen.OrderLaneStateParams{OrgID: pgUUID(t.org), OrderKey: key, OrderSeq: pgtype.Int8{Int64: seq, Valid: true}})
	if err != nil {
		return OrderLane{}, fmt.Errorf("store: order lane: %w", err)
	}
	return OrderLane{Newer: r.Newer, NewerDelivered: r.NewerDelivered, InFlightUntil: optTime(r.InFlightUntil),
		NewerInFlightUntil: optTime(r.NewerInFlightUntil), Now: r.DbNow.Time}, nil
}

// LanePrevious is a job of an order lane as a newer one's freeze reads it (#772): its place, whether its
// alerts may be taken over (Carries), whether its body is stored, so that it took over what was before it (Frozen;
// never a refused message's own part, #790), when it was decided, its payload's alerts and those of them that it took over itself, and the
// alerts that fire in the failed jobs read past, a JSON array of [key, state] (Alerts and Passed are empty unless it Carries).
type LanePrevious struct {
	Seq                  int64
	Carries, Frozen      bool
	CreatedAt            time.Time
	Alerts, Took, Passed []byte
}

// PreviousInLane reads the job before the place seq in the lane key, past those that failed without
// a refusal of the receiver; false when there is none. stuck is the last_error of a job that cannot be prepared.
func (t *OrgTx) PreviousInLane(ctx context.Context, key []byte, seq int64, stuck string) (LanePrevious, bool, error) {
	r, err := t.q.PreviousInLane(ctx, dbgen.PreviousInLaneParams{Stuck: stuck, OrgID: pgUUID(t.org), OrderKey: key,
		OrderSeq: pgtype.Int8{Int64: seq, Valid: true}})
	if errors.Is(err, pgx.ErrNoRows) {
		return LanePrevious{}, false, nil
	}
	if err != nil {
		return LanePrevious{}, false, fmt.Errorf("store: previous in lane: %w", err)
	}
	return LanePrevious{Seq: r.OrderSeq.Int64, Carries: r.Carries, Frozen: r.Frozen, CreatedAt: pgTime(r.CreatedAt), Alerts: []byte(r.Alerts), Took: []byte(r.Took),
		Passed: []byte(r.Passed)}, true, nil
}

// SupersedeByNewer ends a claimed job a newer notification of its lane supersedes (#754): expired,
// never sent; fenced by the claim token.
func (t *OrgTx) SupersedeByNewer(ctx context.Context, id uuid.UUID, token int64) (int64, error) {
	n, err := t.q.SupersedeByNewer(ctx, dbgen.SupersedeByNewerParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Token: token})
	if err != nil {
		return 0, fmt.Errorf("store: supersede by newer: %w", err)
	}
	return n, nil
}

// LaneJob is a job to enqueue at a given place of its order lane (#790).
type LaneJob struct {
	NewDeliveryJob       // OrderKey set; never a digest or a parked heartbeat job
	Seq            int64 // its order_seq
	// CreatedAt is its created_at, by which the history sorts.
	CreatedAt time.Time
}

// EnqueueInLane inserts jobs, due now, each at its place Seq of its lane, ON CONFLICT (org_id, idem_key) DO
// NOTHING, and notifies dash_delivery_jobs; it returns the number inserted.
func (t *OrgTx) EnqueueInLane(ctx context.Context, jobs []LaneJob) (int64, error) {
	var n int64
	for _, j := range jobs {
		if j.IntegrationKind == "" || j.OrderKey == nil || j.CreatedAt.IsZero() || j.DigestDue || !j.SendAt.IsZero() {
			return 0, errors.New("store: not a job of an order lane")
		}
		k, err := t.q.EnqueueInLane(ctx, dbgen.EnqueueInLaneParams{OrgID: pgUUID(t.org), ID: pgUUID(j.ID), IdemKey: j.IdemKey[:],
			ContactPointID: pgUUID(j.ContactPointID), IntegrationUid: j.IntegrationUID, IntegrationIdx: j.IntegrationIdx, IntegrationKind: j.IntegrationKind,
			Kind: j.Kind, MaxAttempts: j.MaxAttempts, TimeoutMs: j.TimeoutMs, ExpiresAt: pgtype.Timestamptz{Time: j.ExpiresAt, Valid: !j.ExpiresAt.IsZero()},
			LifetimeMs: j.Lifetime.Milliseconds(), Fencing: j.Fencing, Payload: string(j.Payload), LineageID: optUUID(j.LineageID), OrderKey: j.OrderKey,
			OrderSeq: j.Seq, CreatedAt: ts(j.CreatedAt), AfterMute: j.AfterMute})
		if err != nil {
			return 0, fmt.Errorf("store: enqueue in lane: %w", err)
		}
		n += k
	}
	if n > 0 {
		if err := t.q.NotifyDeliveryJobs(ctx); err != nil {
			return 0, fmt.Errorf("store: notify delivery jobs: %w", err)
		}
	}
	return n, nil
}

// GateDeliveryJob gates a job that was just enqueued, as one of an owner-of-origin group is (#703).
func (t *OrgTx) GateDeliveryJob(ctx context.Context, id uuid.UUID) error {
	if err := t.q.GateDeliveryJob(ctx, dbgen.GateDeliveryJobParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: gate delivery job: %w", err)
	}
	return nil
}

// WakeEarlierInLane makes due now the jobs before the place seq in the lane key that wait for a later time (#790),
// except those whose last_error is one of except; it returns their number. ordinary: none of the lane's unfinished jobs before seq is
// AfterMute any more, and one that was and waits for a token, by its last_error token, is due now first.
func (t *OrgTx) WakeEarlierInLane(ctx context.Context, key []byte, seq int64, ordinary bool, token string, except []string) (int64, error) {
	if ordinary {
		if err := t.q.UnmarkEarlierInLane(ctx, dbgen.UnmarkEarlierInLaneParams{OrgID: pgUUID(t.org), OrderKey: key, OrderSeq: seq, Token: token}); err != nil {
			return 0, fmt.Errorf("store: unmark earlier in lane: %w", err)
		}
	}
	if except == nil {
		except = []string{} // NULL would match no job
	}
	n, err := t.q.WakeEarlierInLane(ctx, dbgen.WakeEarlierInLaneParams{OrgID: pgUUID(t.org), OrderKey: key, OrderSeq: seq, But: except})
	if err != nil {
		return 0, fmt.Errorf("store: wake earlier in lane: %w", err)
	}
	return n, nil
}

// GroupsInFlight reports until when another message of groups than job is being sent to the integration (nil: none is), in their lanes, if any are given, or in
// a digest, and the database's time (ADR-0086 §10). The caller has the lock of each lane.
func (t *OrgTx) GroupsInFlight(ctx context.Context, job, cp uuid.UUID, uid string, groups []string, lanes [][]byte) (until *time.Time, now time.Time, err error) {
	if lanes == nil {
		lanes = [][]byte{}
	}
	r, err := t.q.GroupsInFlight(ctx, dbgen.GroupsInFlightParams{OrgID: pgUUID(t.org), Lanes: lanes, ID: pgUUID(job), ContactPointID: pgUUID(cp), IntegrationUid: uid, Groups: groups})
	if err != nil {
		return nil, time.Time{}, fmt.Errorf("store: a group's message in flight: %w", err)
	}
	return optTime(r.Until), r.DbNow.Time, nil
}

// SentNews is what a message said of a group: its place in the group's order, the alerts that fire by it, and those that go on though it doesn't tell them
// (JSON arrays of key, state and startsAt).
type SentNews struct {
	Group          string
	Seq            int64
	Waits          bool // it isn't delivered yet
	Fires, Carried []byte
}

// SentAfter is what was delivered to the integration of each of groups by messages after the place afters[i], in the lane lanes[i], if they are given, or in a digest that was
// delivered after since; and with waiting what messages in the lanes, after those places, still wait to say (ADR-0086 §10).
func (t *OrgTx) SentAfter(ctx context.Context, cp uuid.UUID, uid string, groups []string, afters []int64, lanes [][]byte, since time.Time, waiting bool) ([]SentNews, error) {
	if lanes == nil {
		lanes = [][]byte{}
	}
	rows, err := t.q.SentAfter(ctx, dbgen.SentAfterParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), IntegrationUid: uid, Groups: groups, Afters: afters, Lanes: lanes,
		Since: ts(since), Waiting: waiting})
	if err != nil {
		return nil, fmt.Errorf("store: what a group was sent since: %w", err)
	}
	out := make([]SentNews, 0, len(rows))
	for _, r := range rows {
		out = append(out, SentNews{Group: r.Grp, Seq: r.Seq, Waits: r.Waits, Fires: []byte(r.Fires), Carried: []byte(r.Carried)})
	}
	return out, nil
}

// DefaultStatementTimeout ends SetStatementTimeout.
func (t *OrgTx) DefaultStatementTimeout(ctx context.Context) error {
	if err := t.q.DefaultStatementTimeout(ctx); err != nil {
		return fmt.Errorf("store: statement timeout: %w", err)
	}
	return nil
}

// Ticket is the ticket of one alert group at a receiver that makes its own ids (notify_tickets, #757,
// ADR-0088): its id and key ("" when none is known), since when a create may be under way or have lost
// its answer (nil: none), and the database clock.
type Ticket struct {
	ID, Key  string
	CreateAt *time.Time
	Now      time.Time
}

// CreateState is what a send knows of its create.
type CreateState int

// The states.
const (
	CreateUnknown    CreateState = iota // it may have made a ticket: the stamp stays
	CreateSettled                       // none was written, or its answer is certain: the stamp goes
	CreateUnsearched                    // nothing was written, and an earlier one is still unknown: its stamp is put back
)

// TicketDone is what a send learnt: the id and key it found or made ("" none), its create's state, and
// whether the group's ticket has reached its end.
type TicketDone struct {
	ID, Key string
	Create  CreateState
	Closed  bool
}

// TicketForMark reads a ticket under its lock, held until COMMIT (LockTicket, then FOR UPDATE); without a
// row only Now is set.
func (t *OrgTx) TicketForMark(ctx context.Context, key []byte) (Ticket, error) {
	if err := t.q.LockTicket(ctx, dbgen.LockTicketParams{OrgID: pgUUID(t.org), TicketKey: key}); err != nil {
		return Ticket{}, fmt.Errorf("store: lock ticket: %w", err)
	}
	r, err := t.q.TicketForMark(ctx, dbgen.TicketForMarkParams{OrgID: pgUUID(t.org), TicketKey: key})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return Ticket{}, fmt.Errorf("store: ticket: %w", err)
	}
	now, err := t.q.TicketClock(ctx)
	if err != nil {
		return Ticket{}, fmt.Errorf("store: ticket clock: %w", err)
	}
	return Ticket{ID: r.ExternalID.String, Key: r.ExternalKey.String, CreateAt: optTime(r.CreateAt), Now: now.Time}, nil
}

// StampTicket records, before a create is sent, that one is under way: the ticket's row has the stamp and is
// open again.
func (t *OrgTx) StampTicket(ctx context.Context, key []byte, cp uuid.UUID, uid string) (time.Time, error) {
	at, err := t.q.StampTicket(ctx, dbgen.StampTicketParams{OrgID: pgUUID(t.org), TicketKey: key, ContactPointID: pgUUID(cp), IntegrationUid: uid})
	if err != nil {
		return time.Time{}, fmt.Errorf("store: stamp ticket: %w", err)
	}
	return at.Time, nil
}

// FinishTicket records what a send learnt. was and stamp are the row's create_at before and after the send's
// mark (equal when it wrote no stamp): the stamp and the end change only while the row still has stamp; an id
// always replaces the one before.
func (t *OrgTx) FinishTicket(ctx context.Context, key []byte, was, stamp *time.Time, r TicketDone) error {
	opt := func(at *time.Time) pgtype.Timestamptz {
		if at == nil {
			return pgtype.Timestamptz{}
		}
		return ts(*at)
	}
	if err := t.q.FinishTicket(ctx, dbgen.FinishTicketParams{ExternalID: optText(r.ID), ExternalKey: optText(r.Key), Was: opt(was), Stamp: opt(stamp),
		Settled: r.Create == CreateSettled, Unsearched: r.Create == CreateUnsearched, Closed: r.Closed, OrgID: pgUUID(t.org), TicketKey: key}); err != nil {
		return fmt.Errorf("store: finish ticket: %w", err)
	}
	return nil
}

// PruneTickets deletes the organisation's tickets that ended more than 30 days ago, and those that no message
// has touched for 400.
func (t *OrgTx) PruneTickets(ctx context.Context) (int64, error) {
	n, err := t.q.PruneTickets(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: prune tickets: %w", err)
	}
	return n, nil
}
