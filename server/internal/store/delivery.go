package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The delivery engine's statements (#572, T11 §4.6, §4.13.2, ADR-0074). Every method but
// AlertingOrgIDs runs in an organisation-bound transaction (RLS) and names org_id explicitly.

// NewDeliveryJob is one job to enqueue. Lifetime sets expires_at = now() + Lifetime.
type NewDeliveryJob struct {
	ID             uuid.UUID
	IdemKey        [32]byte
	ContactPointID uuid.UUID
	IntegrationUID string
	IntegrationIdx int16
	Kind           string // notification | test
	MaxAttempts    int64
	TimeoutMs      int64
	Lifetime       time.Duration
	Fencing        int64
	Payload        []byte
}

// ClaimedJob is a job this worker claimed. Lost is true when the job's previous claim expired;
// Marked when MarkLostUnknown then found that claim's send mark (an unknown outcome). DBNow is
// Postgres's now() at the claim.
type ClaimedJob struct {
	ID             uuid.UUID
	IdemKey        [32]byte
	ContactPointID uuid.UUID
	IntegrationUID string
	IntegrationIdx int16
	Kind           string
	DueAt          time.Time
	Attempt        int64
	MaxAttempts    int64
	LostResends    int64
	TimeoutMs      int64
	ExpiresAt      time.Time
	Body           []byte
	BodyHash       []byte
	ClaimToken     int64
	Fencing        int64
	Payload        []byte
	CreatedAt      time.Time
	Lost, Marked   bool
	DBNow          time.Time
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
}

// AttemptOutcome is the outcome FinishAttempt writes. Without Answered, response_code,
// response_content_type and response_length stay NULL. Empty strings are NULL.
type AttemptOutcome struct {
	Status         string
	Answered       bool
	ResponseCode   int
	ContentType    string
	ResponseLength int64
	LatencyMs      int64
	Error          string
	ErrorClass     string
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
	Version      int64
	ManagedBy    *string
	CreatedAt    time.Time
	UpdatedAt    time.Time
	DeletedAt    *time.Time
}

var errDeliveryStub = errors.New("store: delivery not implemented")

// AlertingOrgIDs lists the live organisations' ids through public.alerting_org_ids().
func (d *Db) AlertingOrgIDs(ctx context.Context) ([]core.OrgID, error) { return nil, errDeliveryStub }

// EnqueueDeliveryJobs inserts jobs ON CONFLICT (org_id, idem_key) DO NOTHING and notifies
// dash_delivery_jobs; it returns the number inserted.
func (t *OrgTx) EnqueueDeliveryJobs(ctx context.Context, jobs []NewDeliveryJob) (int64, error) {
	return 0, errDeliveryStub
}

// ClaimDeliveryJobs claims at most n due jobs for worker, then runs MarkLostUnknown for each job
// whose previous claim expired.
func (t *OrgTx) ClaimDeliveryJobs(ctx context.Context, worker uuid.UUID, n int) ([]ClaimedJob, error) {
	return nil, errDeliveryStub
}

// MarkLostUnknown turns the job's in_flight attempt row into unknown and counts a lost resend.
func (t *OrgTx) MarkLostUnknown(ctx context.Context, job uuid.UUID) (bool, error) {
	return false, errDeliveryStub
}

// SetDeliveryJobBody stores the rendered body while the claim is token's and no body is stored.
func (t *OrgTx) SetDeliveryJobBody(ctx context.Context, id uuid.UUID, token int64, body []byte, hash [32]byte) (int64, error) {
	return 0, errDeliveryStub
}

// MarkSendStarted writes the send mark: attempt + 1 under the claim token, then the in_flight row.
func (t *OrgTx) MarkSendStarted(ctx context.Context, id uuid.UUID, token int64, a DeliveryAttempt) (int64, bool, error) {
	return 0, false, errDeliveryStub
}

// FinishAttempt writes an attempt's outcome on its in_flight or unknown row.
func (t *OrgTx) FinishAttempt(ctx context.Context, job uuid.UUID, attempt int64, o AttemptOutcome) (int64, error) {
	return 0, errDeliveryStub
}

// FinishDeliveryJob ends the job (delivered, failed or expired) under the claim token.
func (t *OrgTx) FinishDeliveryJob(ctx context.Context, id uuid.UUID, token int64, status, lastErr string) (int64, error) {
	return 0, errDeliveryStub
}

// RetryDeliveryJob makes the job due again after wait, under the claim token.
func (t *OrgTx) RetryDeliveryJob(ctx context.Context, id uuid.UUID, token int64, wait time.Duration, lastErr string) (int64, error) {
	return 0, errDeliveryStub
}

// ReleaseDeliveryJob ends the claim without an attempt.
func (t *OrgTx) ReleaseDeliveryJob(ctx context.Context, id uuid.UUID, token int64) (int64, error) {
	return 0, errDeliveryStub
}

// InsertDeliveryDecision inserts a decision row (attempt 0).
func (t *OrgTx) InsertDeliveryDecision(ctx context.Context, d DeliveryAttempt) error {
	return errDeliveryStub
}

// DeliveryOutcomeCounts counts a contact point's rows since by final status (in_flight excluded).
func (t *OrgTx) DeliveryOutcomeCounts(ctx context.Context, cp uuid.UUID, since time.Time) (map[string]int64, error) {
	return nil, errDeliveryStub
}

// ContactPointByID reads a live contact point; core.ErrNotFound when absent or deleted.
func (t *OrgTx) ContactPointByID(ctx context.Context, id uuid.UUID) (ContactPointRow, error) {
	return ContactPointRow{}, errDeliveryStub
}

// InsertContactPoint inserts a contact point (tests; the contact-point API is #600).
func (t *OrgTx) InsertContactPoint(ctx context.Context, r ContactPointRow) error {
	return errDeliveryStub
}

// DeliveryJobsStats returns the organisation's pending jobs and the oldest due time among them.
func (t *OrgTx) DeliveryJobsStats(ctx context.Context) (int64, *time.Time, error) {
	return 0, nil, errDeliveryStub
}

// PruneDeliveryJobs deletes at most 10 000 jobs finished more than keep ago.
func (t *OrgTx) PruneDeliveryJobs(ctx context.Context, keep time.Duration) (int64, error) {
	return 0, errDeliveryStub
}
