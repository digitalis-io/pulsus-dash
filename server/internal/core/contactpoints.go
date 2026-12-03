package core

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
)

// The contact-point API (#600, ALR-061, ALR-062, T16-028). A contact point is a named list of
// integrations; every secret setting is written through the secret store and read back only as
// its status (T18-020).

// ContactPointDelivery is a contact point's delivery settings (T16 §4.9).
type ContactPointDelivery struct {
	Retries        int  `json:"retries"`
	TimeoutSeconds int  `json:"timeoutSeconds"`
	SendResolved   bool `json:"sendResolved"`
}

// ContactPointIntegration is one integration as the API reads it: Settings is its read view,
// where each secret slot is a SecretStatus. Unsupported is set, with no Settings, for a stored
// integration this server cannot show safely (its kind is not available here).
type ContactPointIntegration struct {
	UID         string
	Kind        string
	Disabled    bool
	Settings    json.RawMessage
	Unsupported bool
}

// ContactPoint is a contact point's read view. ETag is Version.
type ContactPoint struct {
	UID          string
	Name         string
	IsDefault    bool
	Version      int64
	CreatedAt    time.Time
	UpdatedAt    time.Time
	Delivery     ContactPointDelivery
	Integrations []ContactPointIntegration
}

// ContactPointIntegrationSummary is an integration as the list shows it (no settings).
type ContactPointIntegrationSummary struct {
	UID      string
	Kind     string
	Disabled bool
}

// ContactPointSummary is a contact point as the list shows it.
type ContactPointSummary struct {
	UID          string
	Name         string
	IsDefault    bool
	Version      int64
	UpdatedAt    time.Time
	Integrations []ContactPointIntegrationSummary
}

// ContactPointSaveResult is the outcome of a save; Changed is false when nothing was written.
type ContactPointSaveResult struct {
	ContactPoint ContactPoint
	Changed      bool
}

// ContactPointTest is the answer of a test send (T16-028): enums and numbers only. Outcome is
// success, failed or pending; the optional fields are nil when absent.
type ContactPointTest struct {
	Outcome        string
	Integration    string
	Kind           string
	Job            uuid.UUID
	LatencyMs      *int64
	Status         *int64
	ContentKind    *string
	ResponseLength *int64
	Class          *string
	Reason         *string
}

// FieldIssue is one invalid member of a contact point body: its JSON pointer from the body root
// and its message key.
type FieldIssue struct {
	Pointer string
	Key     string
}

// FieldsError is every invalid member of a contact point body (422).
type FieldsError struct{ Fields []FieldIssue }

func (e *FieldsError) Error() string { return "invalid contact point" }

// The reasons of a ContactPointConflictError.
const (
	ConflictStale               = "stale"
	ConflictUIDTaken            = "uid_taken"
	ConflictDefaultTaken        = "default_taken"
	ConflictTestRunning         = "test_running"
	ConflictIntegrationDisabled = "integration_disabled"
)

// ContactPointConflictError is a 409. Current is set only for ConflictStale (If-Match does not
// equal the version, T11-005): the contact point as it is now, read under the lock.
type ContactPointConflictError struct {
	Current *ContactPoint
	Reason  string
}

func (e *ContactPointConflictError) Error() string { return "contact point conflict: " + e.Reason }

// The contact-point API's errors besides ErrNotFound, FieldsError and ContactPointConflictError.
var (
	// ErrSecretStoreUnconfigured: a secret value must be written or used but no KEK is configured.
	ErrSecretStoreUnconfigured = errors.New("the secret store is not configured")
	// ErrSecretUnreadable: a stored secret cannot be opened (its KEK is gone, or its binding fails).
	ErrSecretUnreadable = errors.New("the secret cannot be read; re-enter it")
	// ErrTestTimeout: the test send's deadline passed before its commit was issued; nothing was
	// enqueued.
	ErrTestTimeout = errors.New("the test send did not start within its timeout")
	// ErrDeliveryDisabled: alerting.delivery.enabled is false, so nothing is enqueued or sent
	// (#617): a 409 with hint.reason delivery_disabled.
	ErrDeliveryDisabled = errors.New("contacts: delivery is disabled")
)

// ContactPoints is the contact-point service (internal/alerting/contacts). Bodies are the raw
// request bytes; every write runs in one organisation-bound transaction with its audit events.
type ContactPoints interface {
	// ListContactPoints returns at most 1000 live contact points and whether there were more.
	ListContactPoints(ctx context.Context, rc *RequestCtx) ([]ContactPointSummary, bool, error)
	GetContactPoint(ctx context.Context, rc *RequestCtx, uid string) (ContactPoint, error)
	CreateContactPoint(ctx context.Context, rc *RequestCtx, body []byte) (ContactPoint, error)
	SaveContactPoint(ctx context.Context, rc *RequestCtx, uid string, ifMatch int64, body []byte) (ContactPointSaveResult, error)
	DeleteContactPoint(ctx context.Context, rc *RequestCtx, uid string, ifMatch int64) error
	// TestIntegration enqueues a test send of one integration and answers by its deadline
	// (start + the contact point's timeout); its work goroutine may outlive the call, bounded.
	TestIntegration(ctx context.Context, rc *RequestCtx, uid, integration string) (ContactPointTest, error)
}
