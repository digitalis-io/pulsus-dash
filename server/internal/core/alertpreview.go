package core

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// The notification preview (#709, ALR-013, ALR-064, ALR-099, T16 §4.11): what a rule's firing
// would send, rendered by the delivery worker's own code in one read-only snapshot. Nothing is
// stored, sent or audited.

// PreviewRule is the rule a preview renders: a saved head, or a draft (the saved rule's ID and
// UID when it edits one, else uuid.Nil and "draft") whose title, severity, labels, annotations and
// notify come from the request's members next to the draft.
type PreviewRule struct {
	ID                   uuid.UUID
	UID, Title, Severity string
	Labels, Annotations  map[string]string
	Notify, Draft        bool
}

// BacktestFiring is a backtested firing: the series' own labels and its start.
type BacktestFiring struct {
	Labels  map[string]string
	StartMs int64
}

// PreviewFiring is the firing a preview renders: a past job of the rule, or a backtested firing.
// Exactly one is set.
type PreviewFiring struct {
	Job      *uuid.UUID
	Backtest *BacktestFiring
}

// IntegrationRef names one integration: its contact point's uid and its own uid (integration
// uids are unique within a contact point only).
type IntegrationRef struct {
	ContactPoint, UID string
}

// AlertPreviewInput is one preview: the rule, the firing, the contact point a backtest is sent
// to ("" routed; a job's is its own), one integration (nil every eligible one) and the rules the
// caller may read (the alerts of other rules are withheld).
type AlertPreviewInput struct {
	Rule         PreviewRule
	Firing       PreviewFiring
	ContactPoint string
	Integration  *IntegrationRef
	Readable     RuleSet
}

// AlertPreview is a preview's answer (OpenAPI AlertNotificationPreview).
type AlertPreview struct {
	RenderedAt         time.Time
	Identity           string // saved | draft
	Notify             bool
	Source             string // job | backtest
	Status             string // firing | resolved
	Alerts             int
	PolicyVersion      *int64
	GroupIDPlaceholder bool
	Truncated          bool
	Targets            []PreviewTarget
}

// PreviewTarget is one contact point a preview renders for: its route (nil for a past job or a
// contact point given), and its integrations (nil ContactPoint: the route's receiver is missing).
type PreviewTarget struct {
	RouteID      *string
	RoutePath    []string
	ContactPoint *PreviewContactPoint
	Integrations []PreviewIntegration
}

// PreviewContactPoint names a target's contact point.
type PreviewContactPoint struct {
	UID, Name string
}

// The integration statuses of a preview.
const (
	PreviewStatusRendered        = "rendered"
	PreviewStatusAsSent          = "as_sent"
	PreviewStatusTooLarge        = "too_large"
	PreviewStatusDeferred        = "deferred"
	PreviewStatusWithheld        = "withheld"
	PreviewStatusFailed          = "failed"
	PreviewStatusDisabled        = "disabled"
	PreviewStatusUnsupported     = "unsupported"
	PreviewStatusSettingsInvalid = "settings_invalid"
)

// PreviewIntegration is one integration's preview. Body is the exact body (rendered only; nil
// otherwise); Stored the sent integration's stored size and hash (never its bytes).
type PreviewIntegration struct {
	UID, Kind, Status string
	Reason            string
	Sent              bool
	Withheld          int
	Members           *int
	Fallback          string
	Stored            *PreviewStored
	Errors            []PreviewTemplateError
	Kept, Truncated   int
	Size              *int
	Sha256            string
	Body              []byte
}

// PreviewStored is the sent integration's stored body: its size and SHA-256 (hex), and whether
// the preview's render has the same hash.
type PreviewStored struct {
	Size    int64
	Sha256  string
	Matches bool
}

// PreviewTemplateError is an override that fell back: its member (title or text), its code and
// position, and the code's fixed message after the policy (nil when the policy failed on it).
// Never the template source.
type PreviewTemplateError struct {
	Template, Code string
	Line, Col      int
	Message        *string
}

// PreviewRefusal is a preview the request cannot have (400 or 404): the field's pointer and
// message key, and a hint reason ("" none).
type PreviewRefusal struct {
	Status       int
	Pointer, Key string
	Reason       string
}

func (e *PreviewRefusal) Error() string { return "preview refused: " + e.Key }

// AlertPreviews renders previews (alerting/preview.Service). An error is a *PreviewRefusal, an
// error wrapping redact.ErrPolicy (the policy is unusable), or a store failure.
type AlertPreviews interface {
	PreviewNotification(ctx context.Context, rc *RequestCtx, in AlertPreviewInput) (AlertPreview, error)
}
