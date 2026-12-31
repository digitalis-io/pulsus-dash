package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silenceapi"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silences"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The silence routes (ADR-0098, ALR-077, ALR-078): hand-written, so that the body reaches the strict decoder as it came; described in
// api/openapi.yaml and excluded from the generated server. Reads are alert.rule.read, the others alert.silence.

// Silences is the silence service that the routes use (silenceapi.Service).
type Silences interface {
	List(ctx context.Context, rc *core.RequestCtx, q silenceapi.ListQuery) (silenceapi.List, error)
	Get(ctx context.Context, rc *core.RequestCtx, uid string) (silenceapi.Silence, error)
	Create(ctx context.Context, rc *core.RequestCtx, body []byte) (silenceapi.Saved, error)
	Update(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64, body []byte) (silenceapi.Saved, error)
	Preview(ctx context.Context, rc *core.RequestCtx, body []byte) (silenceapi.Preview, error)
	End(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch *int64, which string) (silenceapi.Changed, error)
	Extend(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch *int64, minutes int64) (silenceapi.Changed, error)
	Labels(ctx context.Context, rc *core.RequestCtx, name *string, q string) (silenceapi.Labels, error)
}

const (
	silencesRoute = "/api/dash/v1/alerting/silences"
	silenceRoute  = silencesRoute + "/{uid}"
	msgNoSilence  = "silence not found"
	// maxLabelText bounds a label's name and the text to look for.
	maxLabelText = 1024
)

// silenceMessages say what is wrong, for people; the codes are for programs.
var silenceMessages = map[string]string{
	silences.CodeSchema:     "this isn't a silence as the API knows it",
	silences.CodeEmpty:      "say what to silence; for all alerts say everything",
	silences.CodeMasked:     "this condition is on a label with values that are masked, or has a mask such as [redacted] in place of the real value. To keep the condition that a silence has, send the whole scope as you read it. Otherwise name the alerts instead: without the condition the silence covers more",
	silences.CodeEndMissing: "a silence needs an end",
	silences.CodeTooLong:    "a silence lasts at most 30 days without a break, and each time of a repeating one at most 7 days",
	silences.CodeTooFar:     "a silence begins, and the last day of a repeating one is, at most 366 days ahead",
	silences.CodeTimesEqual: "it begins and ends at the same time; for a whole day use 00:00 to 24:00",
	silences.CodeZone:       "unknown time zone",
	silences.CodeNoWindow:   "there is no time now or ahead in which it would hold",
	silences.CodeRepeats:    "a repeating silence can't be extended: change its last day",
	silences.CodeLimit:      "too many: at most 500 silences that aren't over, and 400 times ahead of each",
	"silence.reason":        "say why, in 3 to 500 characters",
	"silence.unknown":       "this rule, folder, board or alert doesn't exist, isn't in Shared, or you may not read it",
	"silence.confirm":       "this silences a lot, or may once more rules fire: confirm the number of rules",
	"silence.uid.taken":     "there is a silence with this uid",
	"silence.ended":         "the silence is over: make a new one",
	"silence.unreadable":    "this release can't read the silence: it can only be ended",
	"stale":                 "the silence changed since it was read",
}

type silenceRoutes struct {
	d Deps
	h *historyRoutes
}

func (a *silenceRoutes) mount(r chi.Router) {
	r.Get(silencesRoute, a.list)
	r.Post(silencesRoute, a.create)
	r.Post(silencesRoute+"/preview", a.preview)
	r.Get(silencesRoute+"/labels", a.labels)
	r.Get(silenceRoute, a.get)
	r.Put(silenceRoute, a.update)
	r.Post(silenceRoute+"/end", a.end)
	r.Post(silenceRoute+"/extend", a.extend)
}

func (a *silenceRoutes) available(w http.ResponseWriter) bool {
	if a.d.Silences != nil && !a.d.Org.IsZero() {
		return true
	}
	WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	return false
}

type silenceStaleJSON struct {
	Error   api.ErrorBody       `json:"error"`
	Current *silenceapi.Silence `json:"current,omitempty"`
}

// fail answers a service error: a refusal with its code (400 and 422 as a field, 409 as the hint's reason), 404, else as the alert reads do.
func (a *silenceRoutes) fail(ctx context.Context, w http.ResponseWriter, op string, err error) {
	var re *silenceapi.Refused
	switch {
	case errors.As(err, &re) && re.Kind == silenceapi.Conflict:
		h := hint("reason", re.Code)
		if re.NeedsConfirm() {
			h = hint("reason", re.Code, "confirmRules", re.Rules, "unsure", re.Unsure, "alerts", re.Alerts)
		}
		writeJSON(w, http.StatusConflict, silenceStaleJSON{Error: api.ErrorBody{Code: api.Conflict, Message: silenceMessages[re.Code], Hint: h}, Current: re.Current})
	case errors.As(err, &re):
		status := http.StatusUnprocessableEntity
		if re.Kind == silenceapi.Invalid {
			status = http.StatusBadRequest
		}
		WriteErrorBody(w, status, api.ErrorBody{Code: api.Invalid, Message: silenceMessages[re.Code], Fields: &[]api.FieldError{{Pointer: re.Pointer, MessageKey: re.Code}}})
	case errors.Is(err, core.ErrCursorInvalid):
		writeReqError(w, fieldError("/cursor", "silence.query.cursor.invalid", msgInvalidRequest))
	case errors.Is(err, core.ErrNotFound):
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoSilence)
	default:
		a.h.fail(ctx, w, op, err)
	}
}

// uid is the path's uid, or false (after a 404) when no silence can have it.
func (a *silenceRoutes) uid(w http.ResponseWriter, r *http.Request) (string, bool) {
	uid := chi.URLParam(r, "uid")
	if !uidPattern.MatchString(uid) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgNoSilence)
		return "", false
	}
	return uid, true
}

// body is the request's, of at most silenceapi.MaxBody bytes.
func (a *silenceRoutes) body(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, silenceapi.MaxBody))
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		WriteError(w, http.StatusRequestEntityTooLarge, api.Invalid, "request body too large")
		return nil, false
	case err != nil:
		WriteError(w, http.StatusBadRequest, api.Invalid, "bad request")
		return nil, false
	}
	return b, true
}

// optionalMatch is If-Match where it may be left out: nil then.
func (a *silenceRoutes) optionalMatch(w http.ResponseWriter, r *http.Request) (*int64, bool) {
	if _, there := r.Header["If-Match"]; !there {
		return nil, true
	}
	n, ok := contactIfMatch(w, r)
	return &n, ok
}

func queryRefused(param string) *reqError {
	return fieldError("/"+param, "silence.query."+param+".invalid", msgInvalidRequest)
}

func silenceListQuery(q url.Values) (silenceapi.ListQuery, *reqError) {
	out := silenceapi.ListQuery{States: []string{silenceapi.StateActive, silenceapi.StatePlanned, silenceapi.StateUnreadable}, Limit: silenceapi.DefaultLimit}
	if s, has, ok := single(q, "state"); has {
		st, valid := statesParam(s, append(slices.Clone(out.States), silenceapi.StateEnded))
		if !ok || !valid {
			return out, queryRefused("state")
		}
		out.States = st
	}
	if s, has, ok := single(q, "rule"); has {
		if !ok || !uidPattern.MatchString(s) {
			return out, queryRefused("rule")
		}
		out.Rule = s
	}
	if s, has, ok := single(q, "limit"); has {
		n, err := strconv.Atoi(s)
		if !ok || err != nil || n < 1 || n > silenceapi.MaxLimit {
			return out, queryRefused("limit")
		}
		out.Limit = n
	}
	if s, has, ok := single(q, "cursor"); has {
		if !ok || s == "" {
			return out, queryRefused("cursor")
		}
		out.Cursor = s
	}
	return out, nil
}

func (a *silenceRoutes) list(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	q, e := silenceListQuery(r.URL.Query())
	if e != nil {
		writeReqError(w, e)
		return
	}
	res, err := a.d.Silences.List(r.Context(), ruleRC(r.Context()), q)
	if err != nil {
		a.fail(r.Context(), w, "silences", err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (a *silenceRoutes) get(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := a.uid(w, r)
	if !ok {
		return
	}
	res, err := a.d.Silences.Get(r.Context(), ruleRC(r.Context()), uid)
	if err != nil {
		a.fail(r.Context(), w, "silence", err)
		return
	}
	w.Header().Set("ETag", `"`+res.ETag+`"`)
	writeJSON(w, http.StatusOK, res)
}

func (a *silenceRoutes) create(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	body, ok := a.body(w, r)
	if !ok {
		return
	}
	res, err := a.d.Silences.Create(r.Context(), ruleRC(r.Context()), body)
	if err != nil {
		a.fail(r.Context(), w, "silence create", err)
		return
	}
	w.Header().Set("ETag", `"`+res.Silence.ETag+`"`)
	w.Header().Set("Location", silencesRoute+"/"+res.Silence.UID)
	writeJSON(w, http.StatusCreated, res)
}

func (a *silenceRoutes) update(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := a.uid(w, r)
	if !ok {
		return
	}
	ifMatch, ok := contactIfMatch(w, r)
	if !ok {
		return
	}
	body, ok := a.body(w, r)
	if !ok {
		return
	}
	res, err := a.d.Silences.Update(r.Context(), ruleRC(r.Context()), uid, ifMatch, body)
	if err != nil {
		a.fail(r.Context(), w, "silence save", err)
		return
	}
	w.Header().Set("ETag", `"`+res.Silence.ETag+`"`)
	writeJSON(w, http.StatusOK, res)
}

func (a *silenceRoutes) preview(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	body, ok := a.body(w, r)
	if !ok {
		return
	}
	res, err := a.d.Silences.Preview(r.Context(), ruleRC(r.Context()), body)
	if err != nil {
		a.fail(r.Context(), w, "silence preview", err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// amended serves an end or an extension: do gets the one member of the body, or nil when it isn't there.
func (a *silenceRoutes) amended(w http.ResponseWriter, r *http.Request, op, member string,
	do func(uid string, ifMatch *int64, value json.RawMessage) (silenceapi.Changed, error)) {
	if !a.available(w) {
		return
	}
	uid, ok := a.uid(w, r)
	if !ok {
		return
	}
	ifMatch, ok := a.optionalMatch(w, r)
	if !ok {
		return
	}
	body, ok := a.body(w, r)
	if !ok {
		return
	}
	refuse := func(at string) {
		a.fail(r.Context(), w, op, &silenceapi.Refused{Kind: silenceapi.Invalid, Code: silences.CodeSchema, Pointer: at})
	}
	var in map[string]json.RawMessage
	if t := bytes.TrimSpace(body); !bytes.HasPrefix(t, []byte("{")) || json.Unmarshal(t, &in) != nil {
		refuse("")
		return
	}
	for k := range in {
		if k != member {
			refuse("/" + escapeMember(k))
			return
		}
	}
	res, err := do(uid, ifMatch, in[member])
	if err != nil {
		a.fail(r.Context(), w, op, err)
		return
	}
	w.Header().Set("ETag", `"`+res.ETag+`"`)
	writeJSON(w, http.StatusOK, res)
}

func (a *silenceRoutes) end(w http.ResponseWriter, r *http.Request) {
	a.amended(w, r, "silence end", "which", func(uid string, ifMatch *int64, value json.RawMessage) (silenceapi.Changed, error) {
		var which string
		if err := json.Unmarshal(value, &which); err != nil || (which != silenceapi.EndWindow && which != silenceapi.EndAll) {
			return silenceapi.Changed{}, &silenceapi.Refused{Kind: silenceapi.Invalid, Code: silences.CodeSchema, Pointer: "/which"}
		}
		return a.d.Silences.End(r.Context(), ruleRC(r.Context()), uid, ifMatch, which)
	})
}

func (a *silenceRoutes) extend(w http.ResponseWriter, r *http.Request) {
	a.amended(w, r, "silence extend", "minutes", func(uid string, ifMatch *int64, value json.RawMessage) (silenceapi.Changed, error) {
		var minutes int64
		if err := json.Unmarshal(value, &minutes); err != nil || minutes < 1 {
			return silenceapi.Changed{}, &silenceapi.Refused{Kind: silenceapi.Invalid, Code: silences.CodeSchema, Pointer: "/minutes"}
		}
		return a.d.Silences.Extend(r.Context(), ruleRC(r.Context()), uid, ifMatch, minutes)
	})
}

func (a *silenceRoutes) labels(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	q := r.URL.Query()
	var name *string
	if s, has, ok := single(q, "name"); has {
		if !ok || s == "" || len(s) > maxLabelText {
			writeReqError(w, queryRefused("name"))
			return
		}
		name = &s
	}
	text, _, ok := single(q, "q")
	if !ok || len(text) > maxLabelText {
		writeReqError(w, queryRefused("q"))
		return
	}
	res, err := a.d.Silences.Labels(r.Context(), ruleRC(r.Context()), name, text)
	if err != nil {
		a.fail(r.Context(), w, "silence labels", err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
