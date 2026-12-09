package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The retention routes (plan #641 §3.4, T11-009): hand-written so that the request body is parsed
// strictly; described in api/openapi.yaml and excluded from the generated server.
// Organisation-scoped (D12); the permission is retention.write.

// RetentionPolicies is the retention service the routes use (retention.Service).
type RetentionPolicies interface {
	Get(ctx context.Context, rc *core.RequestCtx) ([]core.RetentionPolicy, error)
	Set(ctx context.Context, rc *core.RequestCtx, d core.RetentionDomain, class int64) (core.RetentionPolicy, bool, error)
}

const (
	retentionRoute    = "/api/dash/v1/retention"
	maxRetentionBody  = 1 << 10
	msgRetentionClass = "retention class not offered for this domain"
	msgRetentionLater = "retention class available from the next release"
	msgRetentionNone  = "unknown retention domain"
)

// retentionBodyShape is the PUT body's only property.
var retentionBodyShape = &redact.Shape{Keys: map[string]*redact.Shape{"class": nil}}

type retentionRoutes struct{ d Deps }

func (a *retentionRoutes) mount(r chi.Router) {
	r.Get(retentionRoute, a.get)
	r.Put(retentionRoute+"/{domain}", a.put)
}

func (a *retentionRoutes) available(w http.ResponseWriter) bool {
	if a.d.Retention != nil && !a.d.Org.IsZero() {
		return true
	}
	WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	return false
}

// The JSON images of the §3.4 schemas.
type (
	retentionPolicyJSON struct {
		Domain     string     `json:"domain"`
		Unit       string     `json:"unit"`
		Class      int64      `json:"class"`
		Default    int64      `json:"default"`
		Classes    []int64    `json:"classes"`
		Floor      time.Time  `json:"floor"`
		ChangedAt  *time.Time `json:"changedAt,omitempty"`
		Converging bool       `json:"converging"`
	}
	retentionListJSON struct {
		Domains []retentionPolicyJSON `json:"domains"`
	}
	retentionSaveJSON struct {
		Policy  retentionPolicyJSON `json:"policy"`
		Changed bool                `json:"changed"`
	}
	retentionPutJSON struct {
		Class *int64 `json:"class"`
	}
)

func toRetentionJSON(p core.RetentionPolicy) retentionPolicyJSON {
	out := retentionPolicyJSON{Domain: string(p.Domain), Class: p.Class, Floor: p.Floor.UTC(), Converging: p.Converging, Classes: []int64{}}
	if spec, err := core.RetentionSpec(p.Domain); err == nil {
		out.Unit, out.Default, out.Classes = string(spec.Unit), spec.Default, append(out.Classes, spec.Classes...)
	}
	if p.ChangedAt != nil {
		t := p.ChangedAt.UTC()
		out.ChangedAt = &t
	}
	return out
}

// fail answers a service error: 404 for an unknown domain, 400 for a class not offered, 422 for a
// staged class, 503 otherwise (logged unless cancelled).
func (a *retentionRoutes) fail(ctx context.Context, w http.ResponseWriter, op string, err error) {
	switch {
	case errors.Is(err, core.ErrRetentionDomain):
		WriteErrorBody(w, http.StatusNotFound, api.ErrorBody{Code: api.NotFound, Message: msgRetentionNone,
			Fields: &[]api.FieldError{{Pointer: "", MessageKey: "retention.domain.unknown"}}})
	case errors.Is(err, core.ErrRetentionClass):
		writeReqError(w, fieldError("/class", "retention.class.invalid", msgRetentionClass))
	case errors.Is(err, core.ErrRetentionClassUnavailable):
		WriteErrorBody(w, http.StatusUnprocessableEntity, api.ErrorBody{Code: api.Invalid, Message: msgRetentionLater,
			Fields: &[]api.FieldError{{Pointer: "/class", MessageKey: "retention.class.unavailable"}}})
	default:
		if !errors.Is(err, context.Canceled) {
			a.d.Logger.ErrorContext(ctx, "retention policy", "op", op, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		}
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	}
}

func (a *retentionRoutes) get(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	ps, err := a.d.Retention.Get(r.Context(), ruleRC(r.Context()))
	if err != nil {
		a.fail(r.Context(), w, "get", err)
		return
	}
	out := retentionListJSON{Domains: make([]retentionPolicyJSON, 0, len(ps))}
	for _, p := range ps {
		out.Domains = append(out.Domains, toRetentionJSON(p))
	}
	writeJSON(w, http.StatusOK, out)
}

// retentionRequest decodes a PUT body strictly: exactly {"class": <integer>}.
func retentionRequest(body []byte) (int64, *reqError) {
	if fe := redact.ExactKeys(body, retentionBodyShape); fe != nil {
		return 0, fieldError(fe.Pointer, "retention.schema.invalid", msgInvalidRequest)
	}
	var req retentionPutJSON
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		var te *json.UnmarshalTypeError
		if errors.As(err, &te) && te.Field == "class" {
			return 0, fieldError("/class", "retention.class.invalid", msgInvalidRequest)
		}
		return 0, fieldError("", "retention.schema.invalid", msgInvalidRequest)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return 0, fieldError("", "retention.schema.invalid", msgInvalidRequest)
	}
	if req.Class == nil {
		return 0, fieldError("/class", "retention.class.invalid", msgInvalidRequest)
	}
	return *req.Class, nil
}

func (a *retentionRoutes) put(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	body, ok := readLimited(w, r, maxRetentionBody)
	if !ok {
		return
	}
	class, e := retentionRequest(body)
	if e != nil {
		writeReqError(w, e)
		return
	}
	p, changed, err := a.d.Retention.Set(r.Context(), ruleRC(r.Context()), core.RetentionDomain(chi.URLParam(r, "domain")), class)
	if err != nil {
		a.fail(r.Context(), w, "set", err)
		return
	}
	writeJSON(w, http.StatusOK, retentionSaveJSON{Policy: toRetentionJSON(p), Changed: changed})
}
