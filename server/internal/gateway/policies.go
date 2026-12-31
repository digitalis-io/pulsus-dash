package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The notification policy routes (#575 §3.4): hand-written so that the raw tree reaches the
// strict parser; described in api/openapi.yaml and excluded from the generated server.
// Organisation-scoped (D12); the permissions are alert.policy.read (GET, simulate) and
// alert.policy.write (PUT), both held by the local principal.

// NotificationPolicies is the notification policy service the routes use (policy.Service).
type NotificationPolicies interface {
	Get(ctx context.Context, rc *core.RequestCtx) (policy.View, error)
	Save(ctx context.Context, rc *core.RequestCtx, ifMatch int64, raw []byte) (policy.SaveResult, error)
	Simulate(ctx context.Context, rc *core.RequestCtx, req policy.SimRequest) (policy.SimResult, error)
	// Destinations answers where the rules' alerts go, and which a draft moves (#764).
	Destinations(ctx context.Context, rc *core.RequestCtx, req policy.DestRequest) (policy.DestResult, error)
	// RouteSets routes a backtest's label sets through the routed version (#578).
	RouteSets(ctx context.Context, rc *core.RequestCtx, sets []map[string]string) (policy.RouteSetsResult, error)
	// Import converts a YAML route block and saves it unless a dry run (#635 §3.3); Export writes
	// a version as YAML.
	Import(ctx context.Context, rc *core.RequestCtx, raw []byte, o policy.ImportOptions) (policy.ImportResult, error)
	Export(ctx context.Context, rc *core.RequestCtx, version string) ([]byte, int64, error)
}

const (
	policyRoute       = "/api/dash/v1/alerting/notification-policy"
	simulateRoute     = "/api/dash/v1/alerting/routing/simulate"
	destinationsRoute = "/api/dash/v1/alerting/routing/destinations"
	policyImportRoute = "/api/dash/v1/alerting/notification-policy/import"
	policyExportRoute = "/api/dash/v1/alerting/notification-policy/export"
	// maxSimSources bounds a simulation's given inhibition sources (#635 §3.3).
	maxSimSources    = 1000
	msgInvalidTree   = "invalid notification policy"
	maxSimulateLabel = 64
)

// policyIfMatch is a strong ETag of a version, 0 included (the first save).
var policyIfMatch = regexp.MustCompile(`^"(0|[1-9][0-9]{0,18})"$`)

type policyRoutes struct{ d Deps }

func (a *policyRoutes) mount(r chi.Router) {
	r.Get(policyRoute, a.get)
	r.Put(policyRoute, a.put)
	r.Post(simulateRoute, a.simulate)
	r.Post(destinationsRoute, a.destinations)
	r.Post(policyImportRoute, a.importYAML)
	r.Get(policyExportRoute, a.export)
}

func (a *policyRoutes) available(w http.ResponseWriter) bool {
	if a.d.Policies != nil && !a.d.Org.IsZero() {
		return true
	}
	WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	return false
}

// The JSON images of §3.4.
type (
	policyJSON struct {
		Policy        policy.Tree `json:"policy"`
		Version       int64       `json:"version"`
		ETag          string      `json:"etag"`
		RoutedVersion int64       `json:"routedVersion"`
		UpdatedAt     *time.Time  `json:"updatedAt,omitempty"`
		UpdatedBy     *api.Author `json:"updatedBy,omitempty"`
		BuiltIn       bool        `json:"builtIn"`
	}
	policySaveJSON struct {
		Policy  policyJSON `json:"policy"`
		Changed bool       `json:"changed"`
	}
	policyConflictJSON struct {
		Error   api.ErrorBody `json:"error"`
		Current policyJSON    `json:"current"`
	}
	simulateRequestJSON struct {
		Labels  map[string]json.RawMessage `json:"labels"`
		Version json.RawMessage            `json:"version"`
		Policy  json.RawMessage            `json:"policy"`
		Sources json.RawMessage            `json:"sources"`
	}
	simReceiverJSON struct {
		Ref     string  `json:"ref"`
		UID     *string `json:"uid"`
		Name    *string `json:"name"`
		Missing bool    `json:"missing"`
	}
	simTimingsJSON struct {
		GroupWaitMs      int64 `json:"groupWaitMs"`
		GroupIntervalMs  int64 `json:"groupIntervalMs"`
		RepeatIntervalMs int64 `json:"repeatIntervalMs"`
	}
	simMatchJSON struct {
		RouteID     string            `json:"routeId"`
		At          []int             `json:"at"`
		RoutePath   []string          `json:"routePath"`
		Name        string            `json:"name"`
		Receiver    simReceiverJSON   `json:"receiver"`
		GroupBy     []string          `json:"groupBy"`
		GroupLabels map[string]string `json:"groupLabels"`
		GroupKey    *string           `json:"groupKey"`
		Timings     simTimingsJSON    `json:"timings"`
		// OwnerOfOrigin (#703): the match pages the owner of the origin; Receiver is the fallback.
		OwnerOfOrigin bool `json:"ownerOfOrigin"`
	}
	simResultJSON struct {
		Version    int64             `json:"version"`
		Draft      bool              `json:"draft"`
		Matches    []simMatchJSON    `json:"matches"`
		Trace      []policy.Step     `json:"trace"`
		Inhibition simInhibitionJSON `json:"inhibition"`
		SilencedBy []simSilenceJSON  `json:"silencedBy"`
	}
	// simSilenceJSON is a silence that holds such an alert back now, until (ms) its present window ends.
	simSilenceJSON struct {
		UID    string `json:"uid"`
		Reason string `json:"reason"`
		Until  int64  `json:"until"`
	}
	// simInhibitionJSON is a simulation's inhibition (#635 §3.3).
	simInhibitionJSON struct {
		Scope       string               `json:"scope"`
		Note        string               `json:"note,omitempty"`
		InhibitedBy *simInhibitedByJSON  `json:"inhibitedBy"`
		Rules       []policy.InhibitStep `json:"rules"`
	}
	simInhibitedByJSON struct {
		ID     string            `json:"id"`
		Name   string            `json:"name"`
		Source map[string]string `json:"source"`
	}
	// policyImportResultJSON is an import's answer (#635 §3.3).
	policyImportResultJSON struct {
		DryRun    bool                    `json:"dryRun"`
		Policy    policyJSON              `json:"policy"`
		Changed   bool                    `json:"changed"`
		Version   int64                   `json:"version"`
		Diff      policy.ImportDiff       `json:"diff"`
		Ignored   []string                `json:"ignored"`
		Receivers []policy.ImportReceiver `json:"receivers"`
	}
	policyImportErrorJSON struct {
		Error policyImportErrorBodyJSON `json:"error"`
	}
	policyImportErrorBodyJSON struct {
		Code    api.ErrorCode           `json:"code"`
		Message string                  `json:"message"`
		Fields  []policyImportFieldJSON `json:"fields"`
	}
	policyImportFieldJSON struct {
		Pointer    string `json:"pointer"`
		MessageKey string `json:"message_key"`
		Line       int    `json:"line"`
	}
)

func toPolicyJSON(v policy.View) policyJSON {
	out := policyJSON{Policy: v.Tree, Version: v.Version, ETag: strconv.FormatInt(v.Version, 10), RoutedVersion: v.Routed, BuiltIn: v.BuiltIn}
	if out.Policy.Routes == nil {
		out.Policy.Routes = []policy.Route{}
	}
	if v.UpdatedAt != nil {
		t := v.UpdatedAt.UTC()
		out.UpdatedAt = &t
	}
	if v.UpdatedBy != nil {
		au := author(*v.UpdatedBy)
		out.UpdatedBy = &au
	}
	return out
}

func writePolicyFields(w http.ResponseWriter, status int, prefix string, fields []policy.FieldError) {
	out := make([]api.FieldError, 0, len(fields))
	for _, f := range fields {
		out = append(out, api.FieldError{Pointer: prefix + f.Pointer, MessageKey: f.Code})
	}
	WriteErrorBody(w, status, api.ErrorBody{Code: api.Invalid, Message: msgInvalidTree, Fields: &out})
}

// policyBody reads a body of at most 1 MiB that is a JSON object: past the limit 413
// policy.limits.size, anything else (null included) 400 policy.schema.invalid at "".
func policyBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, policy.MaxBodyBytes))
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		writePolicyFields(w, http.StatusRequestEntityTooLarge, "", []policy.FieldError{{Pointer: "", Code: policy.CodeSize}})
		return nil, false
	case err != nil:
		WriteError(w, http.StatusBadRequest, api.Invalid, "bad request")
		return nil, false
	}
	var obj map[string]json.RawMessage
	if t := bytes.TrimSpace(body); !bytes.HasPrefix(t, []byte("{")) || json.Unmarshal(t, &obj) != nil {
		writePolicyFields(w, http.StatusBadRequest, "", []policy.FieldError{{Pointer: "", Code: policy.CodeSchema}})
		return nil, false
	}
	return body, true
}

// fail answers a service error: 400 with fields, 409 with the head, 503 otherwise (logged
// unless cancelled; never with a tree or labels).
func (a *policyRoutes) fail(ctx context.Context, w http.ResponseWriter, op, prefix string, err error) {
	var ve *policy.ValidationError
	var ce *policy.ConflictError
	switch {
	case errors.As(err, &ve):
		writePolicyFields(w, http.StatusBadRequest, prefix, ve.Fields)
	case errors.As(err, &ce):
		writeJSON(w, http.StatusConflict, policyConflictJSON{Error: api.ErrorBody{Code: api.Conflict, Message: ce.Error()},
			Current: toPolicyJSON(ce.Current)})
	default:
		if !errors.Is(err, context.Canceled) {
			a.d.Logger.ErrorContext(ctx, "notification policy", "op", op, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		}
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	}
}

func (a *policyRoutes) get(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	v, err := a.d.Policies.Get(r.Context(), ruleRC(r.Context()))
	if err != nil {
		a.fail(r.Context(), w, "get", "", err)
		return
	}
	w.Header().Set("ETag", etag(v.Version))
	writeJSON(w, http.StatusOK, toPolicyJSON(v))
}

func (a *policyRoutes) put(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	h := r.Header.Get("If-Match")
	if h == "" {
		WriteError(w, http.StatusPreconditionRequired, api.Invalid, msgIfMatchNeeded)
		return
	}
	m := policyIfMatch.FindStringSubmatch(h)
	if m == nil {
		WriteError(w, http.StatusBadRequest, api.Invalid, msgIfMatchBad)
		return
	}
	ifMatch, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil {
		WriteError(w, http.StatusBadRequest, api.Invalid, msgIfMatchBad)
		return
	}
	raw, ok := policyBody(w, r)
	if !ok {
		return
	}
	res, err := a.d.Policies.Save(r.Context(), ruleRC(r.Context()), ifMatch, raw)
	if err != nil {
		a.fail(r.Context(), w, "save", "", err)
		return
	}
	w.Header().Set("ETag", etag(res.View.Version))
	writeJSON(w, http.StatusOK, policySaveJSON{Policy: toPolicyJSON(res.View), Changed: res.Changed})
}

// simulateRequest decodes a simulation strictly: labels (1 to 64 pairs of strings), version
// "routed" or "head", and an optional draft tree (checked by the service).
func simulateRequest(body []byte) (policy.SimRequest, *reqError) {
	// Exact member names first: encoding/json matches field names in any case.
	var members map[string]json.RawMessage
	if err := json.Unmarshal(body, &members); err != nil {
		return policy.SimRequest{}, fieldError("", policy.CodeSchema, msgInvalidRequest)
	}
	for k := range members {
		if k != "labels" && k != "version" && k != "policy" && k != "sources" {
			return policy.SimRequest{}, fieldError("/"+strings.NewReplacer("~", "~0", "/", "~1").Replace(k), policy.CodeSchema, msgInvalidRequest)
		}
	}
	var req simulateRequestJSON
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		return policy.SimRequest{}, fieldError("", policy.CodeSchema, msgInvalidRequest)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return policy.SimRequest{}, fieldError("", policy.CodeSchema, msgInvalidRequest)
	}
	if len(req.Labels) < 1 || len(req.Labels) > maxSimulateLabel {
		return policy.SimRequest{}, fieldError("/labels", policy.CodeSchema, msgInvalidRequest)
	}
	// The raw types first: encoding/json reads a null as "" (a label) or as absent (the version).
	out := policy.SimRequest{Labels: make(map[string]string, len(req.Labels))}
	for k, raw := range req.Labels {
		var v string
		if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte(`"`)) || json.Unmarshal(raw, &v) != nil {
			return policy.SimRequest{}, fieldError("/labels/"+strings.NewReplacer("~", "~0", "/", "~1").Replace(k), policy.CodeSchema, msgInvalidRequest)
		}
		out.Labels[k] = v
	}
	if req.Version != nil {
		var v string
		if !bytes.HasPrefix(bytes.TrimSpace(req.Version), []byte(`"`)) || json.Unmarshal(req.Version, &v) != nil || (v != "routed" && v != "head") {
			return policy.SimRequest{}, fieldError("/version", policy.CodeSchema, msgInvalidRequest)
		}
		out.Version = v
	}
	if len(req.Policy) > 0 {
		if bytes.Equal(bytes.TrimSpace(req.Policy), []byte("null")) {
			return policy.SimRequest{}, fieldError("/policy", policy.CodeSchema, msgInvalidRequest)
		}
		out.Draft = req.Policy
	}
	if len(req.Sources) > 0 {
		srcs, e := simSources(req.Sources)
		if e != nil {
			return policy.SimRequest{}, e
		}
		out.Sources, out.HasSources = srcs, true
	}
	return out, nil
}

// simSources reads a simulation's given inhibition sources (#635 §3.3): at most 1 000 label sets
// of 1 to 64 string pairs each, else 400 policy.simulate.sources.
func simSources(raw json.RawMessage) ([]map[string]string, *reqError) {
	bad := fieldError("/sources", "policy.simulate.sources", msgInvalidRequest)
	var sets []map[string]json.RawMessage
	if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("[")) || json.Unmarshal(raw, &sets) != nil || len(sets) > maxSimSources {
		return nil, bad
	}
	out := make([]map[string]string, 0, len(sets))
	for _, set := range sets {
		if len(set) < 1 || len(set) > maxSimulateLabel {
			return nil, bad
		}
		m := make(map[string]string, len(set))
		for k, v := range set {
			var s string
			if !bytes.HasPrefix(bytes.TrimSpace(v), []byte(`"`)) || json.Unmarshal(v, &s) != nil {
				return nil, bad
			}
			m[k] = s
		}
		out = append(out, m)
	}
	return out, nil
}

func (a *policyRoutes) simulate(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	body, ok := policyBody(w, r)
	if !ok {
		return
	}
	req, e := simulateRequest(body)
	if e != nil {
		writeReqError(w, e)
		return
	}
	// The caller's rule scope (T16-036): a caller who does not read every rule is answered from the
	// sources of the rules it reads only.
	set, err := readable(r.Context(), a.d)
	if err != nil {
		a.fail(r.Context(), w, "simulate", "/policy", err)
		return
	}
	req.Readable = &set
	res, err := a.d.Policies.Simulate(r.Context(), ruleRC(r.Context()), req)
	if err != nil {
		a.fail(r.Context(), w, "simulate", "/policy", err)
		return
	}
	out := simResultJSON{Version: res.Version, Draft: res.Draft, Matches: make([]simMatchJSON, 0, len(res.Matches)), Trace: res.Trace,
		Inhibition: simInhibitionJSON{Scope: res.Inhibition.Scope, Note: res.Inhibition.Note, Rules: res.Inhibition.Rules}}
	if out.Inhibition.Scope == "" {
		out.Inhibition.Scope = "all"
	}
	if out.Inhibition.Rules == nil {
		out.Inhibition.Rules = []policy.InhibitStep{}
	}
	if by := res.Inhibition.InhibitedBy; by != nil {
		out.Inhibition.InhibitedBy = &simInhibitedByJSON{ID: by.ID, Name: by.Name, Source: by.Source}
	}
	out.SilencedBy = make([]simSilenceJSON, 0, len(res.SilencedBy))
	for _, s := range res.SilencedBy {
		out.SilencedBy = append(out.SilencedBy, simSilenceJSON{UID: s.UID, Reason: s.Reason, Until: s.Until.UnixMilli()})
	}
	for _, m := range res.Matches {
		out.Matches = append(out.Matches, simMatchJSON{RouteID: m.RouteID, At: m.At, RoutePath: m.RoutePath, Name: m.Name,
			Receiver: simReceiverJSON{Ref: m.Receiver.Ref, UID: m.Receiver.UID, Name: m.Receiver.Name, Missing: m.Receiver.Missing},
			GroupBy:  m.GroupBy, GroupLabels: m.GroupLabels, GroupKey: m.GroupKey, OwnerOfOrigin: m.OwnerOfOrigin,
			Timings: simTimingsJSON{GroupWaitMs: m.Timing.GroupWait.Milliseconds(), GroupIntervalMs: m.Timing.GroupInterval.Milliseconds(),
				RepeatIntervalMs: m.Timing.RepeatInterval.Milliseconds()}})
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, out)
}

// escapeMember is a member name as a JSON pointer segment.
func escapeMember(k string) string { return strings.NewReplacer("~", "~0", "/", "~1").Replace(k) }

// strictMembers reads a JSON object whose members are all in names.
func strictMembers(raw json.RawMessage, at string, names ...string) (map[string]json.RawMessage, *reqError) {
	var ms map[string]json.RawMessage
	if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) || json.Unmarshal(raw, &ms) != nil {
		return nil, fieldError(at, policy.CodeSchema, msgInvalidRequest)
	}
	for k := range ms {
		if len(names) > 0 && !slices.Contains(names, k) {
			return nil, fieldError(at+"/"+escapeMember(k), policy.CodeSchema, msgInvalidRequest)
		}
	}
	return ms, nil
}

// destinationsRequest decodes a destinations question strictly: an optional draft tree (checked by
// the service) and an optional rule.
func destinationsRequest(body []byte) (policy.DestRequest, *reqError) {
	var out policy.DestRequest
	ms, e := strictMembers(body, "", "policy", "rule")
	if e != nil {
		return out, e
	}
	if raw, ok := ms["policy"]; ok {
		if _, e := strictMembers(raw, "/policy"); e != nil {
			return out, e
		}
		out.Draft = raw
	}
	raw, ok := ms["rule"]
	if !ok {
		return out, nil
	}
	if ms, e = strictMembers(raw, "/rule", "uid", "title", "severity", "labels"); e != nil {
		return out, e
	}
	str := func(raw json.RawMessage, at string) (string, *reqError) {
		var s string
		if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte(`"`)) || json.Unmarshal(raw, &s) != nil {
			return "", fieldError(at, policy.CodeSchema, msgInvalidRequest)
		}
		return s, nil
	}
	rule := policy.RuleIn{Labels: map[string]string{}}
	for _, f := range []struct {
		name     string
		to       *string
		required bool
	}{{"uid", &rule.UID, false}, {"title", &rule.Title, true}, {"severity", &rule.Severity, true}} {
		if raw, ok := ms[f.name]; ok || f.required {
			if *f.to, e = str(raw, "/rule/"+f.name); e != nil {
				return out, e
			}
		}
	}
	labels, e := strictMembers(ms["labels"], "/rule/labels")
	if e != nil {
		return out, e
	}
	if len(labels) > maxSimulateLabel {
		return out, fieldError("/rule/labels", policy.CodeSchema, msgInvalidRequest)
	}
	for k, raw := range labels {
		if rule.Labels[k], e = str(raw, "/rule/labels/"+escapeMember(k)); e != nil {
			return out, e
		}
	}
	out.Rule = &rule
	return out, nil
}

// destinations answers POST …/routing/destinations (#764): where the rules the caller reads send
// their alerts, and which of them a draft moves.
func (a *policyRoutes) destinations(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	body, ok := policyBody(w, r)
	if !ok {
		return
	}
	req, e := destinationsRequest(body)
	if e != nil {
		writeReqError(w, e)
		return
	}
	set, err := readable(r.Context(), a.d)
	if err != nil {
		a.fail(r.Context(), w, "destinations", "/policy", err)
		return
	}
	req.Readable = set
	res, err := a.d.Policies.Destinations(r.Context(), ruleRC(r.Context()), req)
	if err != nil {
		a.fail(r.Context(), w, "destinations", "/policy", err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, res)
}

// importYAML answers POST …/notification-policy/import?dryRun=true|false (#635 §3.3): a YAML route
// block of at most 1 MiB (413; another media type 415); a commit needs If-Match (428, 409 stale).
// 200 with the converted policy; 400 policy.import.yaml with its line for a document that is not
// one plain YAML document; 422 with each field's pointer, code and line.
func (a *policyRoutes) importYAML(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || (mt != "application/yaml" && mt != "application/x-yaml" && mt != "text/yaml") {
		WriteError(w, http.StatusUnsupportedMediaType, api.Invalid, "the body must be application/yaml")
		return
	}
	var o policy.ImportOptions
	switch r.URL.Query().Get("dryRun") {
	case "true":
		o.DryRun = true
	case "false", "":
	default:
		WriteError(w, http.StatusBadRequest, api.Invalid, "dryRun must be true or false")
		return
	}
	if !o.DryRun {
		h := r.Header.Get("If-Match")
		if h == "" {
			WriteError(w, http.StatusPreconditionRequired, api.Invalid, msgIfMatchNeeded)
			return
		}
		m := policyIfMatch.FindStringSubmatch(h)
		if m == nil {
			WriteError(w, http.StatusBadRequest, api.Invalid, msgIfMatchBad)
			return
		}
		if o.IfMatch, err = strconv.ParseInt(m[1], 10, 64); err != nil {
			WriteError(w, http.StatusBadRequest, api.Invalid, msgIfMatchBad)
			return
		}
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, policy.MaxBodyBytes))
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		writePolicyFields(w, http.StatusRequestEntityTooLarge, "", []policy.FieldError{{Pointer: "", Code: policy.CodeSize}})
		return
	case err != nil:
		WriteError(w, http.StatusBadRequest, api.Invalid, "bad request")
		return
	}
	res, err := a.d.Policies.Import(r.Context(), ruleRC(r.Context()), body, o)
	var ye *policy.YAMLError
	var ie *policy.ImportError
	switch {
	case errors.As(err, &ye):
		writeJSON(w, http.StatusBadRequest, policyImportErrorJSON{Error: policyImportErrorBodyJSON{Code: api.Invalid, Message: "the document is not plain YAML",
			Fields: []policyImportFieldJSON{{Pointer: "", MessageKey: policy.CodeImportYAML, Line: ye.Line}}}})
		return
	case errors.As(err, &ie):
		fields := make([]policyImportFieldJSON, 0, len(ie.Fields))
		for _, f := range ie.Fields {
			fields = append(fields, policyImportFieldJSON{Pointer: f.Pointer, MessageKey: f.Code, Line: f.Line})
		}
		writeJSON(w, http.StatusUnprocessableEntity, policyImportErrorJSON{Error: policyImportErrorBodyJSON{Code: api.Invalid, Message: msgInvalidTree, Fields: fields}})
		return
	case err != nil:
		a.fail(r.Context(), w, "import", "", err)
		return
	}
	if !res.DryRun {
		w.Header().Set("ETag", etag(res.Version))
	}
	writeJSON(w, http.StatusOK, policyImportResultJSON{DryRun: res.DryRun, Policy: toPolicyJSON(res.View), Changed: res.Changed, Version: res.Version,
		Diff: res.Diff, Ignored: res.Ignored, Receivers: res.Receivers})
}

// export answers GET …/notification-policy/export[?version=routed|head]: the version as YAML with
// its ETag (head by default).
func (a *policyRoutes) export(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	v := r.URL.Query().Get("version")
	switch v {
	case "", "head", "routed":
	default:
		WriteError(w, http.StatusBadRequest, api.Invalid, "version must be routed or head")
		return
	}
	out, version, err := a.d.Policies.Export(r.Context(), ruleRC(r.Context()), v)
	if err != nil {
		a.fail(r.Context(), w, "export", "", err)
		return
	}
	w.Header().Set("ETag", etag(version))
	w.Header().Set("Content-Type", "application/yaml")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(out) // #nosec G705 -- YAML the service encoded from the stored tree, served as application/yaml
}
