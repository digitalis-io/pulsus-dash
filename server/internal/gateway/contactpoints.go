package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The contact-point routes (#600 §3.1): hand-written so that the raw body reaches the service's
// strict decode and secret resolution; described in api/openapi.yaml and excluded from the
// generated server. Organisation-scoped; the local principal holds every permission (D12).
const (
	contactsRoute       = "/api/dash/v1/alerting/contact-points"
	msgNoContactPoint   = "contact point not found"
	msgInvalidContact   = "invalid contact point"
	msgContactConflict  = "contact point conflict"
	msgContactInUse     = "a notification policy or group names the contact point"
	msgSecretUnreadable = "the secret cannot be read; re-enter it"
	msgSecretStoreOff   = "the secret store is not configured"
	msgTestTimeout      = "the test send did not start within its timeout"
	msgDeliveryDisabled = "alerting delivery is disabled"
)

var integrationUIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,19}$`)

// contactRoutes serves the contact-point routes over Deps.ContactPoints.
type contactRoutes struct{ d Deps }

func (a *contactRoutes) mount(r chi.Router) {
	r.Get(contactsRoute, a.list)
	r.Post(contactsRoute, a.create)
	r.Get(contactsRoute+"/{uid}", a.get)
	r.Put(contactsRoute+"/{uid}", a.update)
	r.Delete(contactsRoute+"/{uid}", a.remove)
	r.Post(contactsRoute+"/{uid}/integrations/{integration}/test", a.test)
	r.Get(contactsRoute+"/{uid}/used-by", a.usedBy)
	r.Post(contactsRoute+"/{uid}/roles/{role}", a.moveRole)
}

// ContactRoles moves a role of a contact point service (#764; contacts.Service).
type ContactRoles interface {
	MoveRole(ctx context.Context, rc *core.RequestCtx, uid string, role core.ContactPointRole, from string) (core.ContactPointSaveResult, error)
}

// moveRole answers POST …/contact-points/{uid}/roles/{role}: 200 with the contact point and whether
// the role moved, 404 for a contact point or role that is not there, 409, 422.
func (a *contactRoutes) moveRole(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := contactUID(w, r)
	if !ok {
		return
	}
	role := core.ContactPointRole(chi.URLParam(r, "role"))
	switch role {
	case core.RoleDefault, core.RoleFallback, core.RoleHeartbeat:
	default:
		WriteError(w, http.StatusNotFound, api.NotFound, "no such role")
		return
	}
	body, ok := contactBody(w, r)
	if !ok {
		return
	}
	var req struct {
		From string `json:"from"`
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil || !uidPattern.MatchString(req.From) {
		WriteError(w, http.StatusBadRequest, api.Invalid, msgInvalidRequest)
		return
	}
	m, ok := a.d.ContactPoints.(ContactRoles)
	if !ok {
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	res, err := m.MoveRole(r.Context(), annotationRC(r.Context()), uid, role, req.From)
	if err != nil {
		a.fail(r.Context(), w, "move-role", err)
		return
	}
	w.Header().Set("ETag", etag(res.ContactPoint.Version))
	writeJSON(w, http.StatusOK, cpSaveResultJSON{ContactPoint: toCPJSON(res.ContactPoint), Changed: res.Changed})
}

// ContactUsage is the used-by read of a contact point service (#635 §3.3; contacts.Service).
type ContactUsage interface {
	UsedBy(ctx context.Context, rc *core.RequestCtx, uid string, forDelete bool) (policy.UsedBy, error)
}

// usedByRefusalJSON is a refused delete's body (#635 §3.3): the reason as the error code and the
// used-by answer it was judged by.
type usedByRefusalJSON struct {
	Error  usedByErrorJSON `json:"error"`
	UsedBy policy.UsedBy   `json:"usedBy"`
}

type usedByErrorJSON struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// usedBy answers GET …/contact-points/{uid}/used-by: 200 with the used-by answer, 404; with for=delete
// as a delete judges it (#771), 400 for another value.
func (a *contactRoutes) usedBy(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := contactUID(w, r)
	if !ok {
		return
	}
	u, ok := a.d.ContactPoints.(ContactUsage)
	if !ok {
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	purpose := r.URL.Query()["for"]
	if len(purpose) > 1 || (len(purpose) == 1 && purpose[0] != "delete") {
		WriteError(w, http.StatusBadRequest, api.Invalid, "for must be delete")
		return
	}
	ub, err := u.UsedBy(r.Context(), annotationRC(r.Context()), uid, len(purpose) == 1)
	if err != nil {
		a.fail(r.Context(), w, "used-by", err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, ub)
}

// available writes 503 and returns false without a service or an organisation.
func (a *contactRoutes) available(w http.ResponseWriter) bool {
	if a.d.ContactPoints != nil && !a.d.Org.IsZero() {
		return true
	}
	WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	return false
}

// The JSON images of the §3.1 schemas.
type (
	cpIntegrationJSON struct {
		UID         string          `json:"uid"`
		Kind        string          `json:"kind"`
		Disabled    bool            `json:"disabled"`
		Settings    json.RawMessage `json:"settings,omitempty"`
		Unsupported bool            `json:"unsupported,omitempty"`
	}
	cpJSON struct {
		UID          string                     `json:"uid"`
		Name         string                     `json:"name"`
		IsDefault    bool                       `json:"isDefault"`
		IsFallback   bool                       `json:"isFallback"`
		IsHeartbeat  bool                       `json:"isHeartbeat"`
		Version      int64                      `json:"version"`
		ETag         string                     `json:"etag"`
		CreatedAt    time.Time                  `json:"createdAt"`
		UpdatedAt    time.Time                  `json:"updatedAt"`
		Delivery     core.ContactPointDelivery  `json:"delivery"`
		Templates    core.ContactPointTemplates `json:"templates"`
		Integrations []cpIntegrationJSON        `json:"integrations"`
		Health       *cpHealthJSON              `json:"health,omitempty"`
		LimitsState  string                     `json:"limitsState,omitempty"`
		ManagedBy    string                     `json:"managedBy,omitempty"`
	}
	// cpHealthJSON is ContactPointHealth: the alerting status's health fields (core.DeliveryHealth
	// over the same rows) plus the refusal reason (#615).
	cpHealthJSON struct {
		WindowSeconds   int64      `json:"windowSeconds"`
		State           string     `json:"state"`
		SuccessRatio    *float64   `json:"successRatio"`
		Delivered       int64      `json:"delivered"`
		Failed          int64      `json:"failed"`
		Unsent          int64      `json:"unsent"`
		LastDeliveredAt *int64     `json:"lastDeliveredAt"`
		LastFailedAt    *int64     `json:"lastFailedAt"`
		Reason          string     `json:"reason,omitempty"`
		ReasonAt        *int64     `json:"reasonAt,omitempty"`
		Week            cpWeekJSON `json:"week"`
	}
	// cpWeekJSON is ContactPointWeek (#765): since is absent when the counts cover all 7 days.
	cpWeekJSON struct {
		Since        *int64                  `json:"since,omitempty"`
		Sent         int64                   `json:"sent"`
		Failed       int64                   `json:"failed"`
		LastFailure  *cpFailureJSON          `json:"lastFailure,omitempty"`
		Integrations []cpIntegrationWeekJSON `json:"integrations"`
	}
	cpIntegrationWeekJSON struct {
		UID         string         `json:"uid"`
		Sent        int64          `json:"sent"`
		Failed      int64          `json:"failed"`
		LastFailed  bool           `json:"lastFailed"`
		LastFailure *cpFailureJSON `json:"lastFailure,omitempty"`
	}
	cpFailureJSON struct {
		At          int64  `json:"at"`
		Integration string `json:"integration"`
		Kind        string `json:"kind"`
		Class       string `json:"class"`
		Status      *int64 `json:"status,omitempty"`
		Reason      string `json:"reason,omitempty"`
		Field       string `json:"field,omitempty"`
	}
	cpIntegrationSummaryJSON struct {
		UID      string `json:"uid"`
		Kind     string `json:"kind"`
		Disabled bool   `json:"disabled"`
	}
	cpSummaryJSON struct {
		UID          string                     `json:"uid"`
		Name         string                     `json:"name"`
		IsDefault    bool                       `json:"isDefault"`
		IsFallback   bool                       `json:"isFallback"`
		IsHeartbeat  bool                       `json:"isHeartbeat"`
		Version      int64                      `json:"version"`
		ETag         string                     `json:"etag"`
		UpdatedAt    time.Time                  `json:"updatedAt"`
		Integrations []cpIntegrationSummaryJSON `json:"integrations"`
		ManagedBy    string                     `json:"managedBy,omitempty"`
		RouteCount   *int                       `json:"routeCount,omitempty"`
		LastFailed   []string                   `json:"lastFailed"`
	}
	cpListJSON struct {
		Items     []cpSummaryJSON `json:"items"`
		Truncated bool            `json:"truncated"`
	}
	cpSaveResultJSON struct {
		ContactPoint cpJSON `json:"contactPoint"`
		Changed      bool   `json:"changed"`
	}
	cpConflictJSON struct {
		Error   api.ErrorBody `json:"error"`
		Current cpJSON        `json:"current"`
	}
	cpTestJSON struct {
		Outcome        string  `json:"outcome"`
		Integration    string  `json:"integration"`
		Kind           string  `json:"kind"`
		Job            string  `json:"job"`
		LatencyMs      *int64  `json:"latencyMs,omitempty"`
		Status         *int64  `json:"status,omitempty"`
		ContentKind    *string `json:"contentKind,omitempty"`
		ResponseLength *int64  `json:"responseLength,omitempty"`
		Class          *string `json:"class,omitempty"`
		Reason         *string `json:"reason,omitempty"`
		Field          *string `json:"field,omitempty"`
	}
)

func toCPJSON(c core.ContactPoint) cpJSON {
	out := cpJSON{UID: c.UID, Name: c.Name, IsDefault: c.IsDefault, IsFallback: c.IsFallback, IsHeartbeat: c.IsHeartbeat, Version: c.Version,
		ETag:      strconv.FormatInt(c.Version, 10),
		CreatedAt: c.CreatedAt.UTC(), UpdatedAt: c.UpdatedAt.UTC(), Delivery: c.Delivery, Templates: c.Templates, Integrations: make([]cpIntegrationJSON, 0, len(c.Integrations)),
		LimitsState: c.LimitsState, ManagedBy: c.ManagedBy}
	for _, i := range c.Integrations {
		out.Integrations = append(out.Integrations, cpIntegrationJSON{UID: i.UID, Kind: i.Kind, Disabled: i.Disabled, Settings: i.Settings,
			Unsupported: i.Unsupported})
	}
	if h := c.Health; h != nil {
		state, ratio, delivered, failed, lastDelivered, lastFailed := core.DeliveryHealth(h.Outcomes)
		out.Health = &cpHealthJSON{WindowSeconds: int64(core.DeliveryHealthWindow / time.Second), State: string(state),
			SuccessRatio: ratio, Delivered: delivered, Failed: failed, LastDeliveredAt: epochOrNil(lastDelivered),
			LastFailedAt: epochOrNil(lastFailed), Reason: string(h.Reason.Shown()), Unsent: h.Outcomes.Unsent, Week: toWeekJSON(h.Week)}
		if h.ReasonAt != nil {
			out.Health.ReasonAt = epochOrNil(*h.ReasonAt)
		}
	}
	return out
}

func toWeekJSON(w core.DeliveryWeek) cpWeekJSON {
	out := cpWeekJSON{Sent: w.Sent, Failed: w.Failed, LastFailure: toFailureJSON(w.LastFailure), Integrations: make([]cpIntegrationWeekJSON, 0, len(w.Integrations))}
	if w.Since != nil {
		out.Since = epochOrNil(*w.Since)
	}
	for _, i := range w.Integrations {
		out.Integrations = append(out.Integrations, cpIntegrationWeekJSON{UID: i.UID, Sent: i.Sent, Failed: i.Failed, LastFailed: i.LastFailed,
			LastFailure: toFailureJSON(i.LastFailure)})
	}
	return out
}

func toFailureJSON(f *core.DeliveryFailure) *cpFailureJSON {
	if f == nil {
		return nil
	}
	return &cpFailureJSON{At: f.At.UnixMilli(), Integration: f.Integration, Kind: f.Kind, Class: f.Class, Status: f.Status, Reason: f.Reason, Field: f.Field}
}

// inUseMessage says what holds a contact point and what can be done (#771).
func inUseMessage(r core.ContactPointRefs) string {
	if n := len(r.Versions); n > 0 {
		switch old := r.Versions[n-1]; {
		case old >= r.Newest:
			return "the notification policy names the contact point: point its routes elsewhere first"
		case r.SendingOff:
			return fmt.Sprintf("sending is off, and alerts or notifications that wait or are open still go by policy version %d, which names the contact point: "+
				"turn sending on, and delete it once version %d is in use", old, r.Newest)
		default:
			return fmt.Sprintf("alerts still go by policy version %d, which names the contact point: delete it once version %d is in use", old, r.Newest)
		}
	}
	if r.Groups > 0 && r.SendingOff {
		return "sending is off, and open notifications use the contact point: turn sending on, and wait until they are resolved"
	}
	if r.Groups > 0 {
		return "open notifications use the contact point: wait until they are resolved"
	}
	return msgContactInUse
}

// fail answers a service error (§3.1). Only a stale save or delete carries the current contact
// point; no answer carries the submitted body.
func (a *contactRoutes) fail(ctx context.Context, w http.ResponseWriter, op string, err error) {
	var fe *core.FieldsError
	var ce *core.ContactPointConflictError
	var ur *policy.UsedByRefusal
	switch {
	case errors.As(err, &ur):
		status, msg := http.StatusConflict, "what uses the contact point changed since it was read"
		switch ur.Reason {
		case policy.ReasonOrgWide:
			status, msg = http.StatusForbidden, "deleting a contact point routes use needs access to every rule"
		case policy.ReasonConfirm:
			status, msg = http.StatusPreconditionRequired, "routes and rules use the contact point: confirm with its used-by digest"
		}
		writeJSON(w, status, usedByRefusalJSON{Error: usedByErrorJSON{Code: ur.Reason, Message: msg}, UsedBy: ur.UsedBy})
	case errors.As(err, &fe):
		fields := make([]api.FieldError, 0, len(fe.Fields))
		for _, f := range fe.Fields {
			fields = append(fields, api.FieldError{Pointer: f.Pointer, MessageKey: f.Key})
		}
		WriteErrorBody(w, http.StatusUnprocessableEntity, api.ErrorBody{Code: api.Invalid, Message: msgInvalidContact, Fields: &fields})
	case errors.As(err, &ce) && ce.Reason == core.ConflictStale && ce.Current != nil:
		writeJSON(w, http.StatusConflict, cpConflictJSON{Error: api.ErrorBody{Code: api.Conflict, Message: "contact point changed since it was read"},
			Current: toCPJSON(*ce.Current)})
	case errors.As(err, &ce) && ce.Refs != nil:
		versions := ce.Refs.Versions
		if versions == nil {
			versions = []int64{}
		}
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: inUseMessage(*ce.Refs),
			Hint: hint("reason", ce.Reason, "sendingOff", ce.Refs.SendingOff, "refs", map[string]any{"versions": versions, "groups": ce.Refs.Groups})})
	case errors.As(err, &ce) && ce.Reason == core.ConflictBusy:
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: "alerts are being processed right now: try again in a moment",
			Hint: hint("reason", ce.Reason)})
	case errors.As(err, &ce) && ce.Reason == core.ConflictHolderChanged:
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: "another contact point holds the role",
			Hint: hint("reason", ce.Reason, "holder", ce.Holder)})
	case errors.As(err, &ce):
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: msgContactConflict, Hint: hint("reason", ce.Reason)})
	case errors.Is(err, core.ErrDeliveryDisabled):
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: msgDeliveryDisabled,
			Hint: hint("reason", "delivery_disabled")})
	case errors.Is(err, core.ErrNotFound):
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoContactPoint)
	case errors.Is(err, core.ErrSecretStoreUnconfigured):
		WriteErrorBody(w, http.StatusServiceUnavailable, api.ErrorBody{Code: api.Unavailable, Message: msgSecretStoreOff,
			Hint: hint("reason", "secret_store_unconfigured")})
	case errors.Is(err, core.ErrTestTimeout):
		WriteErrorBody(w, http.StatusServiceUnavailable, api.ErrorBody{Code: api.Unavailable, Message: msgTestTimeout, Hint: hint("reason", "test_timeout")})
	case errors.Is(err, core.ErrSecretUnreadable):
		WriteError(w, http.StatusInternalServerError, api.Internal, msgSecretUnreadable)
	default:
		if !errors.Is(err, context.Canceled) {
			// The store's error text never carries a secret value (bodies are never logged).
			a.d.Logger.ErrorContext(ctx, "contact points", "op", op, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		}
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	}
}

// contactUID is the path's uid, or false (after a 404) when no contact point can have it.
func contactUID(w http.ResponseWriter, r *http.Request) (string, bool) {
	uid := chi.URLParam(r, "uid")
	if !uidPattern.MatchString(uid) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoContactPoint)
		return "", false
	}
	return uid, true
}

// contactIfMatch is the request's single strong If-Match ETag, checked before any service call:
// absent → 428; empty, repeated (two header lines or a list) or malformed → 400.
func contactIfMatch(w http.ResponseWriter, r *http.Request) (int64, bool) {
	vs, present := r.Header["If-Match"]
	if !present || len(vs) == 0 {
		WriteError(w, http.StatusPreconditionRequired, api.Invalid, msgIfMatchNeeded)
		return 0, false
	}
	if len(vs) != 1 || vs[0] == "" {
		WriteError(w, http.StatusBadRequest, api.Invalid, msgIfMatchBad)
		return 0, false
	}
	n, status, msg := parseIfMatch(&vs[0])
	if status != 0 {
		WriteError(w, status, api.Invalid, msg)
		return 0, false
	}
	return n, true
}

// contactBody reads a body to its end (413 past the 2 MiB limit of bodyLimit) and refuses one
// that is not a JSON object (400).
func contactBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	body, err := io.ReadAll(r.Body)
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		WriteError(w, http.StatusRequestEntityTooLarge, api.Invalid, "request body too large")
		return nil, false
	case err != nil:
		WriteError(w, http.StatusBadRequest, api.Invalid, "bad request")
		return nil, false
	}
	if t := bytes.TrimSpace(body); len(t) == 0 || t[0] != '{' || !json.Valid(t) {
		clear(body)
		WriteError(w, http.StatusBadRequest, api.Invalid, msgInvalidRequest)
		return nil, false
	}
	return body, true
}

func (a *contactRoutes) list(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	items, truncated, err := a.d.ContactPoints.ListContactPoints(r.Context(), annotationRC(r.Context()))
	if err != nil {
		a.fail(r.Context(), w, "list", err)
		return
	}
	out := cpListJSON{Items: make([]cpSummaryJSON, 0, len(items)), Truncated: truncated}
	for _, s := range items {
		integs := make([]cpIntegrationSummaryJSON, 0, len(s.Integrations))
		for _, i := range s.Integrations {
			integs = append(integs, cpIntegrationSummaryJSON{UID: i.UID, Kind: i.Kind, Disabled: i.Disabled})
		}
		lastFailed := s.LastFailed
		if lastFailed == nil {
			lastFailed = []string{}
		}
		out.Items = append(out.Items, cpSummaryJSON{UID: s.UID, Name: s.Name, IsDefault: s.IsDefault, IsFallback: s.IsFallback, IsHeartbeat: s.IsHeartbeat,
			Version: s.Version, ETag: strconv.FormatInt(s.Version, 10),
			UpdatedAt: s.UpdatedAt.UTC(), Integrations: integs, ManagedBy: s.ManagedBy, RouteCount: s.RouteCount, LastFailed: lastFailed})
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *contactRoutes) create(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	body, ok := contactBody(w, r)
	if !ok {
		return
	}
	cp, err := a.d.ContactPoints.CreateContactPoint(r.Context(), annotationRC(r.Context()), body)
	clear(body) // the plaintext of any secret value (the service's copies are zeroed once sealed)
	if err != nil {
		a.fail(r.Context(), w, "create", err)
		return
	}
	w.Header().Set("ETag", etag(cp.Version))
	w.Header().Set("Location", contactsRoute+"/"+cp.UID)
	writeJSON(w, http.StatusCreated, toCPJSON(cp))
}

func (a *contactRoutes) get(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := contactUID(w, r)
	if !ok {
		return
	}
	cp, err := a.d.ContactPoints.GetContactPoint(r.Context(), annotationRC(r.Context()), uid)
	if err != nil {
		a.fail(r.Context(), w, "get", err)
		return
	}
	w.Header().Set("ETag", etag(cp.Version))
	writeJSON(w, http.StatusOK, toCPJSON(cp))
}

func (a *contactRoutes) update(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := contactUID(w, r)
	if !ok {
		return
	}
	ifMatch, ok := contactIfMatch(w, r)
	if !ok {
		return
	}
	body, ok := contactBody(w, r)
	if !ok {
		return
	}
	res, err := a.d.ContactPoints.SaveContactPoint(r.Context(), annotationRC(r.Context()), uid, ifMatch, body)
	clear(body)
	if err != nil {
		a.fail(r.Context(), w, "save", err)
		return
	}
	w.Header().Set("ETag", etag(res.ContactPoint.Version))
	writeJSON(w, http.StatusOK, cpSaveResultJSON{ContactPoint: toCPJSON(res.ContactPoint), Changed: res.Changed})
}

func (a *contactRoutes) remove(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := contactUID(w, r)
	if !ok {
		return
	}
	ifMatch, ok := contactIfMatch(w, r)
	if !ok {
		return
	}
	if err := a.d.ContactPoints.DeleteContactPoint(r.Context(), annotationRC(r.Context()), uid, ifMatch, r.URL.Query().Get("confirm")); err != nil {
		a.fail(r.Context(), w, "delete", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *contactRoutes) test(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := contactUID(w, r)
	if !ok {
		return
	}
	integration := chi.URLParam(r, "integration")
	if !integrationUIDPattern.MatchString(integration) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoContactPoint)
		return
	}
	res, err := a.d.ContactPoints.TestIntegration(r.Context(), annotationRC(r.Context()), uid, integration)
	if err != nil {
		a.fail(r.Context(), w, "test", err)
		return
	}
	writeJSON(w, http.StatusOK, cpTestJSON{Outcome: res.Outcome, Integration: res.Integration, Kind: res.Kind, Job: res.Job.String(),
		LatencyMs: res.LatencyMs, Status: res.Status, ContentKind: res.ContentKind, ResponseLength: res.ResponseLength, Class: res.Class,
		Reason: res.Reason, Field: res.Field})
}
