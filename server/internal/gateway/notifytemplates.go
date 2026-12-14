package gateway

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The template library routes (#628 §3.5, ALR-064): hand-written so that the body is decoded
// strictly; described in api/openapi.yaml and excluded from the generated server.
// Organisation-scoped; reads are alert.contact.read, writes alert.contact.write (the local
// principal holds every permission, D12).
const (
	libraryRoute        = "/api/dash/v1/alerting/notification-templates"
	maxLibraryRequest   = 160 << 10
	msgNoTemplate       = "notification template not found"
	msgInvalidTemplate  = "invalid notification template"
	msgTemplateConflict = "notification template conflict"
	msgTemplateInUse    = "a contact point or library template calls the template"
	keySchemaInvalid    = "template.schema.invalid"
)

// templateNamePattern is a library entry's name (the table's CHECK).
var templateNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`)

// templateTagPattern is one strong "<id>.<version>" entity tag: a lowercase UUID and a decimal.
var templateTagPattern = regexp.MustCompile(`^"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([1-9][0-9]{0,18})"$`)

// libraryRoutes serves the five template library routes over Deps.NotificationTemplates.
type libraryRoutes struct{ d Deps }

func (a *libraryRoutes) mount(r chi.Router) {
	r.Get(libraryRoute, a.list)
	r.Post(libraryRoute, a.create)
	r.Get(libraryRoute+"/{name}", a.get)
	r.Put(libraryRoute+"/{name}", a.update)
	r.Delete(libraryRoute+"/{name}", a.remove)
}

// available writes 503 and returns false without a service or an organisation.
func (a *libraryRoutes) available(w http.ResponseWriter) bool {
	if a.d.NotificationTemplates != nil && !a.d.Org.IsZero() {
		return true
	}
	WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	return false
}

// The JSON images of the §3.5 schemas.
type (
	libraryCreateJSON struct {
		Name *string `json:"name"`
		Body *string `json:"body"`
	}
	libraryWriteJSON struct {
		Body *string `json:"body"`
	}
	libraryRefsJSON struct {
		ContactPoints []string `json:"contactPoints"`
		Templates     []string `json:"templates"`
	}
	librarySummaryJSON struct {
		Name      string    `json:"name"`
		Version   int64     `json:"version"`
		ETag      string    `json:"etag"`
		Bytes     int       `json:"bytes"`
		Defines   []string  `json:"defines"`
		UpdatedAt time.Time `json:"updatedAt"`
	}
	libraryTemplateJSON struct {
		librarySummaryJSON
		Body      string          `json:"body"`
		Calls     []string        `json:"calls"`
		UsedBy    libraryRefsJSON `json:"usedBy"`
		CreatedAt time.Time       `json:"createdAt"`
	}
	libraryListJSON struct {
		Items []librarySummaryJSON `json:"items"`
	}
	librarySaveJSON struct {
		Changed  bool                `json:"changed"`
		Template libraryTemplateJSON `json:"template"`
	}
	libraryConflictJSON struct {
		Error   api.ErrorBody       `json:"error"`
		Current libraryTemplateJSON `json:"current"`
	}
)

// The exact member names of the bodies (encoding/json alone accepts any case).
var (
	libraryCreateShape = &redact.Shape{Keys: map[string]*redact.Shape{"name": nil, "body": nil}}
	libraryWriteShape  = &redact.Shape{Keys: map[string]*redact.Shape{"body": nil}}
)

func nonNil(xs []string) []string {
	if xs == nil {
		return []string{}
	}
	return xs
}

func toLibrarySummary(s core.NotificationTemplateSummary) librarySummaryJSON {
	return librarySummaryJSON{Name: s.Name, Version: s.Version, ETag: libraryETag(s.Tag()), Bytes: s.Bytes, Defines: nonNil(s.Defines),
		UpdatedAt: s.UpdatedAt.UTC()}
}

func toLibraryTemplate(t core.NotificationTemplate) libraryTemplateJSON {
	return libraryTemplateJSON{librarySummaryJSON: toLibrarySummary(t.NotificationTemplateSummary), Body: t.Body, Calls: nonNil(t.Calls),
		UsedBy: libraryRefsJSON{ContactPoints: nonNil(t.UsedBy.ContactPoints), Templates: nonNil(t.UsedBy.Templates)}, CreatedAt: t.CreatedAt.UTC()}
}

// libraryETag is a tag as the ETag header and the JSON etag member carry it: the strong
// "<id>.<version>", quotes included, so either is sent back verbatim as If-Match.
func libraryETag(t core.TemplateTag) string { return `"` + t.String() + `"` }

// schemaInvalid is the 400 of a body or If-Match outside the schema.
func schemaInvalid(w http.ResponseWriter) {
	writeReqError(w, fieldError("", keySchemaInvalid, msgInvalidTemplate))
}

// libraryBody reads a body of at most 160 KiB (413 past it) and decodes it strictly into v against
// shape: not one JSON object, an unknown or wrong-case member, a missing one or trailing data is
// 400.
func libraryBody(w http.ResponseWriter, r *http.Request, shape *redact.Shape, v any) bool {
	body, ok := readLimited(w, r, maxLibraryRequest)
	if !ok {
		return false
	}
	if fe := redact.ExactKeys(body, shape); fe != nil || !strictDecode(body, v) {
		schemaInvalid(w)
		return false
	}
	return true
}

// templateName is the path's name, or false (after a 404) when no entry can have it.
func templateName(w http.ResponseWriter, r *http.Request) (string, bool) {
	name := chi.URLParam(r, "name")
	if !templateNamePattern.MatchString(name) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoTemplate)
		return "", false
	}
	return name, true
}

// templateIfMatch is the request's one strong "<id>.<version>" If-Match: absent → 428; anything
// else that is not exactly one such tag → 400.
func templateIfMatch(w http.ResponseWriter, r *http.Request) (core.TemplateTag, bool) {
	vs, present := r.Header["If-Match"]
	if !present || len(vs) == 0 {
		WriteError(w, http.StatusPreconditionRequired, api.Invalid, msgIfMatchNeeded)
		return core.TemplateTag{}, false
	}
	var m []string
	if len(vs) == 1 {
		m = templateTagPattern.FindStringSubmatch(vs[0])
	}
	if m == nil {
		schemaInvalid(w)
		return core.TemplateTag{}, false
	}
	id, err := uuid.Parse(m[1])
	v, verr := strconv.ParseInt(m[2], 10, 64)
	if err != nil || verr != nil {
		schemaInvalid(w)
		return core.TemplateTag{}, false
	}
	return core.TemplateTag{ID: id, Version: v}, true
}

// fail answers a service error (§3.5). Only a stale write carries the current entry; no answer
// carries the submitted body.
func (a *libraryRoutes) fail(ctx context.Context, w http.ResponseWriter, op string, err error) {
	var fe *core.FieldsError
	var ce *core.NotificationTemplateConflictError
	switch {
	case errors.As(err, &fe):
		fields := make([]api.FieldError, 0, len(fe.Fields))
		for _, f := range fe.Fields {
			fields = append(fields, api.FieldError{Pointer: f.Pointer, MessageKey: f.Key})
		}
		slices.SortStableFunc(fields, func(a, b api.FieldError) int { return strings.Compare(a.Pointer, b.Pointer) })
		WriteErrorBody(w, http.StatusUnprocessableEntity, api.ErrorBody{Code: api.Invalid, Message: msgInvalidTemplate, Fields: &fields})
	case errors.As(err, &ce) && ce.Reason == core.TemplateConflictStale && ce.Current != nil:
		writeJSON(w, http.StatusConflict, libraryConflictJSON{Error: api.ErrorBody{Code: api.Conflict, Message: "notification template changed since it was read",
			Hint: hint("reason", ce.Reason)}, Current: toLibraryTemplate(*ce.Current)})
	case errors.As(err, &ce) && ce.Refs != nil:
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: msgTemplateInUse,
			Hint: hint("reason", ce.Reason, "refs", libraryRefsJSON{ContactPoints: nonNil(ce.Refs.ContactPoints), Templates: nonNil(ce.Refs.Templates)})})
	case errors.As(err, &ce):
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: msgTemplateConflict, Hint: hint("reason", ce.Reason)})
	case errors.Is(err, core.ErrNotFound):
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoTemplate)
	default:
		if !errors.Is(err, context.Canceled) {
			a.d.Logger.ErrorContext(ctx, "notification templates", "op", op, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		}
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	}
}

func (a *libraryRoutes) list(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	items, err := a.d.NotificationTemplates.ListNotificationTemplates(r.Context(), annotationRC(r.Context()))
	if err != nil {
		a.fail(r.Context(), w, "list", err)
		return
	}
	out := libraryListJSON{Items: make([]librarySummaryJSON, 0, len(items))}
	for _, s := range items {
		out.Items = append(out.Items, toLibrarySummary(s))
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *libraryRoutes) create(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	var req libraryCreateJSON
	if !libraryBody(w, r, libraryCreateShape, &req) {
		return
	}
	if req.Name == nil || req.Body == nil {
		schemaInvalid(w)
		return
	}
	t, err := a.d.NotificationTemplates.CreateNotificationTemplate(r.Context(), annotationRC(r.Context()), *req.Name, *req.Body)
	if err != nil {
		a.fail(r.Context(), w, "create", err)
		return
	}
	w.Header().Set("ETag", libraryETag(t.Tag()))
	w.Header().Set("Location", libraryRoute+"/"+t.Name)
	writeJSON(w, http.StatusCreated, toLibraryTemplate(t))
}

func (a *libraryRoutes) get(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	name, ok := templateName(w, r)
	if !ok {
		return
	}
	t, err := a.d.NotificationTemplates.GetNotificationTemplate(r.Context(), annotationRC(r.Context()), name)
	if err != nil {
		a.fail(r.Context(), w, "get", err)
		return
	}
	w.Header().Set("ETag", libraryETag(t.Tag()))
	writeJSON(w, http.StatusOK, toLibraryTemplate(t))
}

func (a *libraryRoutes) update(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	name, ok := templateName(w, r)
	if !ok {
		return
	}
	tag, ok := templateIfMatch(w, r)
	if !ok {
		return
	}
	var req libraryWriteJSON
	if !libraryBody(w, r, libraryWriteShape, &req) {
		return
	}
	if req.Body == nil {
		schemaInvalid(w)
		return
	}
	res, err := a.d.NotificationTemplates.SaveNotificationTemplate(r.Context(), annotationRC(r.Context()), name, tag, *req.Body)
	if err != nil {
		a.fail(r.Context(), w, "save", err)
		return
	}
	w.Header().Set("ETag", libraryETag(res.Template.Tag()))
	writeJSON(w, http.StatusOK, librarySaveJSON{Changed: res.Changed, Template: toLibraryTemplate(res.Template)})
}

func (a *libraryRoutes) remove(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	name, ok := templateName(w, r)
	if !ok {
		return
	}
	tag, ok := templateIfMatch(w, r)
	if !ok {
		return
	}
	if err := a.d.NotificationTemplates.DeleteNotificationTemplate(r.Context(), annotationRC(r.Context()), name, tag); err != nil {
		a.fail(r.Context(), w, "delete", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
