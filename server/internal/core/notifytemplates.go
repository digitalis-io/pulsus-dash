package core

import (
	"context"
	"strconv"
	"time"

	"github.com/google/uuid"
)

// The notification template library (#628, ALR-064, T16 §4.11): named Go template sources of an
// organisation that contact point overrides and other entries call with {{template "name" .}}.
// Each entry is a mutable, audited row (T11-005, T11-017) whose ETag is "<id>.<version>".

// The reasons of a NotificationTemplateConflictError.
const (
	TemplateConflictExists = "template_exists"
	TemplateConflictStale  = "stale"
	TemplateConflictInUse  = "template_in_use"
)

// TemplateRefs are what calls a library entry: contact points (uids) and other entries (names),
// each sorted and at most 100.
type TemplateRefs struct{ ContactPoints, Templates []string }

// IsZero reports whether nothing is referenced.
func (r TemplateRefs) IsZero() bool { return len(r.ContactPoints) == 0 && len(r.Templates) == 0 }

// TemplateDraft is an unsaved library entry a preview renders with (#628 §3.5): it replaces the
// stored entry of its name, or adds one.
type TemplateDraft struct{ Name, Body string }

// TemplateTag is an entry's strong entity tag "<id>.<version>": the id is new on each create, so
// a tag is never repeated after the entry is deleted and created again.
type TemplateTag struct {
	ID      uuid.UUID
	Version int64
}

// String is the tag's text, without the quotes of the header.
func (t TemplateTag) String() string { return t.ID.String() + "." + strconv.FormatInt(t.Version, 10) }

// NotificationTemplateSummary is an entry as the list shows it: Defines are the names it defines
// besides its own, sorted.
type NotificationTemplateSummary struct {
	Name      string
	ID        uuid.UUID
	Version   int64
	Bytes     int
	Defines   []string
	UpdatedAt time.Time
}

// Tag is the summary's entity tag.
func (s NotificationTemplateSummary) Tag() TemplateTag {
	return TemplateTag{ID: s.ID, Version: s.Version}
}

// NotificationTemplate is an entry as GET reads it: its body, the names it calls and what calls
// anything it provides.
type NotificationTemplate struct {
	NotificationTemplateSummary
	Body      string
	Calls     []string
	UsedBy    TemplateRefs
	CreatedAt time.Time
}

// NotificationTemplateSaveResult is a PUT's answer; Changed is false when the body was the stored
// one (nothing written).
type NotificationTemplateSaveResult struct {
	Changed  bool
	Template NotificationTemplate
}

// NotificationTemplateConflictError is a 409: template_exists on create, stale (Current is the
// entry as it is now) or template_in_use (Refs are the referrers the write would break).
type NotificationTemplateConflictError struct {
	Reason  string
	Current *NotificationTemplate
	Refs    *TemplateRefs
}

func (e *NotificationTemplateConflictError) Error() string {
	return "notification template conflict: " + e.Reason
}

// NotificationTemplates is the template library service (contacts.Service). An invalid entry is a
// *FieldsError (422); a missing one ErrNotFound (404).
type NotificationTemplates interface {
	ListNotificationTemplates(ctx context.Context, rc *RequestCtx) ([]NotificationTemplateSummary, error)
	GetNotificationTemplate(ctx context.Context, rc *RequestCtx, name string) (NotificationTemplate, error)
	CreateNotificationTemplate(ctx context.Context, rc *RequestCtx, name, body string) (NotificationTemplate, error)
	SaveNotificationTemplate(ctx context.Context, rc *RequestCtx, name string, ifMatch TemplateTag, body string) (NotificationTemplateSaveResult, error)
	DeleteNotificationTemplate(ctx context.Context, rc *RequestCtx, name string, ifMatch TemplateTag) error
}
