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
	// RateLimit is the integration limit (#633, T16-015): at most Count notifications per
	// IntervalSeconds to each of the contact point's integrations; nil is no limit.
	RateLimit *ContactPointRateLimit `json:"rateLimit,omitempty"`
}

// ContactPointRateLimit is a contact point's integration limit (#633): Count 1–1000 per
// IntervalSeconds 1–3600.
type ContactPointRateLimit struct {
	Count           int `json:"count"`
	IntervalSeconds int `json:"intervalSeconds"`
}

// The rate-limit activation states as the API shows them (#633, T16-015): limits are enforced
// only while active.
const (
	LimitsPendingUpgrade = "pending_upgrade"
	LimitsActive         = "active"
	LimitsDeactivated    = "deactivated"
)

// ContactPointTemplates are a contact point's template overrides (#573, ALR-064): nil members
// render the defaults.
type ContactPointTemplates struct {
	Title *string `json:"title,omitempty"`
	Text  *string `json:"text,omitempty"`
}

// IsZero reports whether no member is set.
func (t ContactPointTemplates) IsZero() bool { return t.Title == nil && t.Text == nil }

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

// DeliveryRefusal is the fixed, non-secret reason a delivery was refused before or instead of
// reaching its receiver (#615): it names the rule that refused, never the URL or the address.
type DeliveryRefusal string

// The refusal reasons. The first five are the egress policy's (docs/server/egress.md); redirect
// is a 3xx answer, never followed.
const (
	RefusalMode        DeliveryRefusal = "mode"         // egress.mode deny
	RefusalScheme      DeliveryRefusal = "scheme"       // not https (or http without allow_http)
	RefusalHost        DeliveryRefusal = "host"         // not in egress.allow_hosts
	RefusalDeniedCIDR  DeliveryRefusal = "denied_cidr"  // in the fixed deny list, no exception covers it
	RefusalClusterCIDR DeliveryRefusal = "cluster_cidr" // in alerting.delivery.egress.cluster_cidrs
	RefusalRedirect    DeliveryRefusal = "redirect"     // the receiver answered 3xx
)

// DeliveryHeldRulePaused is the last_error of a notification job the delivery worker holds while
// its rule is paused (#616); the resume route wakes the jobs that carry it.
const DeliveryHeldRulePaused = "rule paused"

// DeliveryRefusals are every refusal reason, in a fixed order.
func DeliveryRefusals() []DeliveryRefusal {
	return []DeliveryRefusal{RefusalMode, RefusalScheme, RefusalHost, RefusalDeniedCIDR, RefusalClusterCIDR, RefusalRedirect}
}

// ValidRefusal reports whether s is one of DeliveryRefusals.
func ValidRefusal(s string) bool {
	for _, r := range DeliveryRefusals() {
		if string(r) == s {
			return true
		}
	}
	return false
}

// Shown is the reason an API answer gives (#767): both address rules read denied_cidr, so a tenant
// cannot tell the cluster's ranges from any other blocked address. The rows and the operator's logs
// keep the exact rule.
func (r DeliveryRefusal) Shown() DeliveryRefusal {
	if r == RefusalClusterCIDR {
		return RefusalDeniedCIDR
	}
	return r
}

// ContactPointHealth is a contact point's delivery health over DeliveryHealthWindow (T16-016):
// its rows from the shared outcome query (DeliveryHealth reads Outcomes.Sends, as the alerting
// status does, so both surfaces agree) and, when the newest finished notification row was
// refused, its reason and time (#615); and its finished notifications of the last 7 days (#765).
type ContactPointHealth struct {
	Outcomes DeliveryOutcomes
	Reason   DeliveryRefusal
	ReasonAt *time.Time
	Week     DeliveryWeek
}

// DeliveryFailure is an integration's latest failed notification (#765): when it ended, the
// integration and its kind then, and why, in the test send's fixed tokens. Reason is "" when the
// class says all; Status is nil without an answer.
type DeliveryFailure struct {
	At                               time.Time
	Integration, Kind, Class, Reason string
	// Field is the receiver's field that a ticket_field reason names (#757), "" for any other.
	Field  string
	Status *int64
}

// IntegrationWeek is one current integration's finished notifications of the last 7 days (#765).
// LastFailed: it is enabled and its last one to finish failed.
type IntegrationWeek struct {
	UID          string
	Sent, Failed int64
	LastFailed   bool
	LastFailure  *DeliveryFailure
}

// DeliveryWeek is a contact point's finished notifications of the last 7 days (T16-016, #765),
// counted by the hour in which each finished.
type DeliveryWeek struct {
	Since        *time.Time        // nil: counted for the whole 7 days
	Sent, Failed int64             // removed integrations included
	LastFailure  *DeliveryFailure  // the newest, removed integrations included
	Integrations []IntegrationWeek // the current ones, in their order
}

// ContactPoint is a contact point's read view. ETag is Version.
type ContactPoint struct {
	UID          string
	Name         string
	IsDefault    bool
	IsFallback   bool
	IsHeartbeat  bool // the organisation's heartbeat point (#645)
	Version      int64
	CreatedAt    time.Time
	UpdatedAt    time.Time
	Delivery     ContactPointDelivery
	Templates    ContactPointTemplates
	Integrations []ContactPointIntegration
	Health       *ContactPointHealth // GET only
	// LimitsState is the deployment's rate-limit activation state (#633): pending_upgrade,
	// active or deactivated; a limit or digest is enforced only while active.
	LimitsState string
	// ManagedBy is what manages the contact point (#763), "" when it is edited through the API.
	ManagedBy string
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
	IsFallback   bool
	IsHeartbeat  bool
	Version      int64
	UpdatedAt    time.Time
	Integrations []ContactPointIntegrationSummary
	ManagedBy    string // "" when it is edited through the API (#763)
	// RouteCount is the number of routes its used-by answer lists (#763); nil while the
	// notification policy cannot be read.
	RouteCount *int
	// LastFailed are the uids of its enabled integrations whose last notification failed within 7
	// days (#765).
	LastFailed []string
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
	Field          *string // the receiver's field of reason ticket_field (#757)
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
	ConflictStale          = "stale"
	ConflictUIDTaken       = "uid_taken"
	ConflictDefaultTaken   = "default_taken"
	ConflictFallbackTaken  = "fallback_taken"
	ConflictHeartbeatTaken = "heartbeat_taken" // #645: one heartbeat point per organisation
	// ConflictManaged: a provisioned contact point (managed_by provisioning:…) is not edited
	// through the API (#645); the deployment heartbeat's may be deleted.
	ConflictManaged             = "contact_point_managed"
	ConflictTestRunning         = "test_running"
	ConflictIntegrationDisabled = "integration_disabled"
	// ConflictInUse: a notification policy version that can still send or a group's receiver
	// reference names the contact point (#575, #771); Refs lists them.
	ConflictInUse = "contact_point_in_use"
	// ConflictBusy: a delete has to wait for the alerting leader, which wrote for longer than it waits
	// (#771); the same request goes through a moment later.
	ConflictBusy = "contact_point_busy"
	// ConflictHolderChanged: a role is held by another contact point than the one its move names
	// (#764); Holder is that one, nil when none holds it.
	ConflictHolderChanged = "holder_changed"
)

// ContactPointRole is a role of one contact point per organisation, as the API names it (#764).
type ContactPointRole string

// The roles.
const (
	RoleDefault   ContactPointRole = "default"
	RoleFallback  ContactPointRole = "fallback"
	RoleHeartbeat ContactPointRole = "heartbeat"
)

// ContactPointName is a contact point by uid and name.
type ContactPointName struct {
	UID  string `json:"uid"`
	Name string `json:"name"`
}

// ContactPointRefs are what holds a contact point being deleted (#575): the policy versions that name
// it and can still send, and the number of notification groups. Newest is the newest policy version;
// SendingOff, that no dispatcher works and the server's own setting is off (#771).
type ContactPointRefs struct {
	Versions   []int64
	Groups     int64
	Newest     int64
	SendingOff bool
}

// ContactPointConflictError is a 409. Current is set only for ConflictStale (If-Match does not
// equal the version, T11-005): the contact point as it is now, read under the lock.
type ContactPointConflictError struct {
	Current *ContactPoint
	Reason  string
	Refs    *ContactPointRefs // set for ConflictInUse
	Holder  *ContactPointName // set for ConflictHolderChanged; nil: no holder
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
	// DeleteContactPoint deletes the contact point when ifMatch is its version; one a listed route
	// places alerts under needs an organisation-wide caller and confirm, the digest of its used-by
	// answer (#635 §3.3).
	DeleteContactPoint(ctx context.Context, rc *RequestCtx, uid string, ifMatch int64, confirm string) error
	// TestIntegration enqueues a test send of one integration and answers by its deadline
	// (start + the contact point's timeout); its work goroutine may outlive the call, bounded.
	TestIntegration(ctx context.Context, rc *RequestCtx, uid, integration string) (ContactPointTest, error)
}
