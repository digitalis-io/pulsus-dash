package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The incident routes (#695 part 1, T16 §5.1): hand-written handlers over Deps.AlertIncidents,
// described in api/openapi.yaml and excluded from the generated server. The list and the detail
// declare alert.rule.read, the writes alert.ack (the local principal holds both, D12). Only the
// rules the caller may read make an incident (R, T11-024): one whose members are all unreadable is
// the unknown incident's 404.
const incidentsRoute = "/api/dash/v1/alerting/incidents"

// incidentLimits is the list's page size.
var incidentLimits = historyLimits{def: 50, max: 200}

// incidentRoutes serves the five incident routes; h gives them the history routes' error answers.
type incidentRoutes struct {
	d Deps
	h *historyRoutes
}

func (a *incidentRoutes) mount(r chi.Router) {
	r.Get(incidentsRoute, a.list)
	r.Get(incidentsRoute+"/{id}", a.detail)
	for _, act := range []core.IncidentAction{core.IncidentAck, core.IncidentUnack, core.IncidentResolve} {
		r.Post(incidentsRoute+"/{id}/"+string(act), func(w http.ResponseWriter, r *http.Request) { a.set(w, r, act) })
	}
}

// available writes 503 and returns false without a service or an organisation.
func (a *incidentRoutes) available(w http.ResponseWriter) bool {
	if a.d.AlertIncidents != nil && !a.d.Org.IsZero() {
		return true
	}
	WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	return false
}

// parseIncidentQuery validates status, from, to, limit and cursor in that order (§3.4).
func parseIncidentQuery(q url.Values) (core.AlertIncidentQuery, *reqError) {
	out := core.AlertIncidentQuery{Status: core.IncidentStatusOpen}
	if s, has, ok := single(q, "status"); has {
		if !ok || (s != core.IncidentStatusOpen && s != core.IncidentStatusResolved && s != core.IncidentStatusAll) {
			return core.AlertIncidentQuery{}, queryFail("status")
		}
		out.Status = s
	}
	var ok bool
	if out.From, ok = timeParam(q, "from"); !ok {
		return core.AlertIncidentQuery{}, queryFail("from")
	}
	if out.To, ok = timeParam(q, "to"); !ok {
		return core.AlertIncidentQuery{}, queryFail("to")
	}
	if out.Limit, ok = historyLimitParam(q, incidentLimits); !ok {
		return core.AlertIncidentQuery{}, queryFail("limit")
	}
	c, e := cursorParam(q)
	if e != nil {
		return core.AlertIncidentQuery{}, e
	}
	out.Cursor = c
	return out, nil
}

// incidentID is the path's incident id, or false after a 404 (the unknown incident's body).
func incidentID(w http.ResponseWriter, r *http.Request) (string, bool) {
	id := chi.URLParam(r, "id")
	if _, ok := core.ParseIncidentID(id); !ok {
		WriteError(w, http.StatusNotFound, api.NotFound, msgHistoryNotFound)
		return "", false
	}
	return id, true
}

// fail answers an incident error: 409 alerts.incident.notOpen, 409 alerts.incident.merged, 403
// incident.partialRead, else the
// history routes' answers (400 history.cursor.invalid, 403 scope.restricted, 404, 503 reason).
func (a *incidentRoutes) fail(ctx context.Context, w http.ResponseWriter, op string, err error) {
	switch {
	case errors.Is(err, core.ErrIncidentNotOpen):
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: "the incident is not open",
			Hint: hint("reason", "alerts.incident.notOpen")})
	case errors.Is(err, core.ErrIncidentMerged):
		WriteErrorBody(w, http.StatusConflict, api.ErrorBody{Code: api.Conflict, Message: "the incident merged into another",
			Hint: hint("reason", "alerts.incident.merged")})
	case errors.Is(err, core.ErrIncidentPartialRead):
		WriteErrorBody(w, http.StatusForbidden, api.ErrorBody{Code: api.Forbidden, Message: msgForbidden, Hint: hint("reason", "incident.partialRead")})
	default:
		a.h.fail(ctx, w, op, err)
	}
}

// writeRawJSON answers 200 with b.
func writeRawJSON(w http.ResponseWriter, b []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(b) // #nosec G705 -- JSON the service encoded, served as application/json
	_, _ = w.Write([]byte("\n"))
}

// readScope is the caller's readable rules and the read check of the snapshot (T11-024, #530).
func (a *incidentRoutes) readScope(ctx context.Context) (core.RuleSet, core.RuleReadFilter, error) {
	set, err := readable(ctx, a.d)
	if err != nil {
		return core.RuleSet{}, nil, err
	}
	return set, authz.ReadFilter(a.d.Authz), nil
}

func (a *incidentRoutes) list(w http.ResponseWriter, r *http.Request) {
	q, e := parseIncidentQuery(r.URL.Query())
	if e != nil {
		writeReqError(w, e)
		return
	}
	if !a.available(w) {
		return
	}
	ctx := r.Context()
	set, check, err := a.readScope(ctx)
	if err != nil {
		a.fail(ctx, w, "incidents", err)
		return
	}
	q.Readable, q.ReadCheck = set, check
	page, err := a.d.AlertIncidents.Incidents(ctx, ruleRC(ctx), q)
	if err != nil {
		a.fail(ctx, w, "incidents", err)
		return
	}
	items := make([]json.RawMessage, 0, len(page.Items))
	for _, it := range page.Items {
		b, err := history.EncodeIncident(it)
		if err != nil {
			a.h.encodeFailed(ctx, w, err)
			return
		}
		items = append(items, b)
	}
	body := struct {
		Items      []json.RawMessage `json:"items"`
		NextCursor string            `json:"nextCursor,omitempty"`
	}{Items: items, NextCursor: page.NextCursor}
	b, err := json.Marshal(body)
	if err != nil {
		a.h.encodeFailed(ctx, w, err)
		return
	}
	writeRawJSON(w, b)
}

func (a *incidentRoutes) detail(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	id, ok := incidentID(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	set, check, err := a.readScope(ctx)
	if err != nil {
		a.fail(ctx, w, "incident", err)
		return
	}
	d, err := a.d.AlertIncidents.Incident(ctx, ruleRC(ctx), id, set, check)
	if err != nil {
		a.fail(ctx, w, "incident", err)
		return
	}
	b, err := history.EncodeIncidentDetail(d)
	if err != nil {
		a.h.encodeFailed(ctx, w, err)
		return
	}
	writeRawJSON(w, b)
}

// set answers an ack, an unack or a resolve: 404 for an id other than INC-n, 400
// alerts.incident.body.invalid for a body, then the service's answer.
func (a *incidentRoutes) set(w http.ResponseWriter, r *http.Request, act core.IncidentAction) {
	if !a.available(w) {
		return
	}
	id, ok := incidentID(w, r)
	if !ok {
		return
	}
	var one [1]byte
	if n, _ := io.ReadFull(r.Body, one[:]); n > 0 {
		writeReqError(w, fieldError("", "alerts.incident.body.invalid", "an incident "+string(act)+" takes no body"))
		return
	}
	ctx := r.Context()
	set, check, err := a.readScope(ctx)
	if err != nil {
		a.fail(ctx, w, "incident."+string(act), err)
		return
	}
	inc, err := a.d.AlertIncidents.SetIncident(ctx, ruleRC(ctx), id, act, set, check)
	if err != nil {
		a.fail(ctx, w, "incident."+string(act), err)
		return
	}
	b, err := history.EncodeIncident(inc)
	if err != nil {
		a.h.encodeFailed(ctx, w, err)
		return
	}
	writeRawJSON(w, b)
}
