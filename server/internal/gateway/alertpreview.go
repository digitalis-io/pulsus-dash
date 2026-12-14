package gateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"

	"github.com/google/uuid"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/push"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The notification preview route (#709 §3.4, §4.2): POST /api/dash/v1/alerting/preview renders
// what a rule's firing would send, per contact point and integration (core.AlertPreviews). The
// body is read strictly; a saved rule is read as getAlertRule reads it; a draft is checked by
// ParsePreview with its title, owner team, severity, labels, annotations and notify beside it,
// and needs alert.rule.write on that owner team. The answer is at most 16 MiB serialized: entries
// past the budget are deferred (fetched by a new preview naming the integration). Hand-written;
// described in api/openapi.yaml (previewAlertNotification) and excluded from generation.
const (
	alertPreviewRoute = "/api/dash/v1/alerting/preview"
	// maxAlertPreviewBody bounds the request (a draft's queries and its labels).
	maxAlertPreviewBody = 256 << 10
	// previewResponseBudget bounds the serialized answer; previewStub is what each entry not yet
	// encoded is reserved.
	previewResponseBudget = 16 << 20
	previewStub           = 512
	msgInvalidPreviewReq  = "invalid notification preview"
	maxPreviewLabels      = 64
	maxPreviewAnnotations = 16
	maxPreviewAnnotation  = 16384
	maxPreviewTitle       = 200
)

type alertPreviewRoutes struct{ d Deps }

func (a *alertPreviewRoutes) mount(r interface {
	Post(pattern string, h http.HandlerFunc)
}) {
	r.Post(alertPreviewRoute, a.serve)
}

// previewMeta are the members of rule a draft carries beside it.
var previewMeta = []string{"ownerTeam", "title", "severity", "labels", "annotations", "notify"}

// The request's members.
var (
	alertPreviewKeys = []bodyKey{{"rule", true, nil}, {"firing", true, nil}, {"contactPoint", false, nil}, {"integration", false, nil}}
	ruleKeys         = []string{"uid", "draft", "ownerTeam", "title", "severity", "labels", "annotations", "notify"}
)

// alertPreviewRequest is a decoded request.
type alertPreviewRequest struct {
	uid         string
	draft       json.RawMessage
	meta        map[string]json.RawMessage
	job         *uuid.UUID
	backtest    *core.BacktestFiring
	contactPt   string
	integration *core.IntegrationRef
}

// strictObject reads a JSON object's members, refusing a member outside keys (field.unknown at
// pointer/member) and a repeated one; null is not an object.
func strictObject(pointer string, raw json.RawMessage, keys []string) (map[string]json.RawMessage, *reqError) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return nil, fieldError(pointer, "field.type", "must be an object")
	}
	out := map[string]json.RawMessage{}
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return nil, fieldError(pointer, "field.type", "must be an object")
		}
		k, _ := tok.(string)
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			return nil, fieldError(pointer, "field.type", "must be an object")
		}
		p := pointer + "/" + k
		if _, seen := out[k]; seen {
			return nil, fieldError(p, "field.duplicate", "repeated field")
		}
		if !slices.Contains(keys, k) {
			return nil, fieldError(p, "field.unknown", "unknown field")
		}
		out[k] = v
	}
	return out, nil
}


// stringMap reads an object of strings with at most n members, each value at most max bytes
// (0: any).
func stringMap(pointer string, v json.RawMessage, n, max int) (map[string]string, *reqError) {
	var m map[string]string
	if json.Unmarshal(v, &m) != nil || m == nil {
		return nil, fieldError(pointer, "field.type", "must be an object of strings")
	}
	if len(m) > n {
		return nil, fieldError(pointer, "field.range", "at most "+strconv.Itoa(n)+" members")
	}
	for k, s := range m {
		if k == "" || (max > 0 && len(s) > max) {
			return nil, fieldError(pointer, "field.range", "a member is out of range")
		}
	}
	return m, nil
}

// readAlertPreview is the request (§3.4): its shape, then the rule's members as the firing allows.
func readAlertPreview(w http.ResponseWriter, r *http.Request) (alertPreviewRequest, *reqError) {
	m, e := readMembers(w, r, maxAlertPreviewBody, alertPreviewKeys)
	if e != nil {
		return alertPreviewRequest{}, e
	}
	var out alertPreviewRequest
	rule, e := strictObject("/rule", m["rule"], ruleKeys)
	if e != nil {
		return out, e
	}
	firing, e := strictObject("/firing", m["firing"], []string{"job", "backtest"})
	if e != nil {
		return out, e
	}
	if len(firing) != 1 {
		return out, fieldError("/firing", "field.range", "exactly one of job and backtest")
	}
	if v, ok := firing["job"]; ok {
		var s string
		if json.Unmarshal(v, &s) != nil {
			return out, fieldError("/firing/job", "field.type", "must be a uuid")
		}
		id, err := uuid.Parse(s)
		if err != nil || len(s) != 36 {
			return out, fieldError("/firing/job", "field.type", "must be a uuid")
		}
		out.job = &id
	}
	if v, ok := firing["backtest"]; ok {
		bt, e := strictObject("/firing/backtest", v, []string{"labels", "startMs"})
		if e != nil {
			return out, e
		}
		for _, k := range []string{"labels", "startMs"} {
			if _, ok := bt[k]; !ok {
				return out, fieldError("/firing/backtest/"+k, "field.required", k+" is required")
			}
		}
		labels, e := stringMap("/firing/backtest/labels", bt["labels"], maxPreviewLabels, 0)
		if e != nil {
			return out, e
		}
		start, e := integerOf("/firing/backtest/startMs", bt["startMs"])
		if e != nil {
			return out, e
		}
		if start < 0 || start > maxTimeMs {
			return out, fieldError("/firing/backtest/startMs", "field.range", "startMs is out of range")
		}
		out.backtest = &core.BacktestFiring{Labels: labels, StartMs: start}
	}
	if v, ok := rule["uid"]; ok {
		if json.Unmarshal(v, &out.uid) != nil || out.uid == "" || len(out.uid) > 40 {
			return out, fieldError("/rule/uid", "field.type", "must be a rule uid")
		}
	}
	out.draft = rule["draft"]
	out.meta = map[string]json.RawMessage{}
	for _, k := range previewMeta {
		if v, ok := rule[k]; ok {
			out.meta[k] = v
		}
	}
	// A past job renders its frozen alerts: the rule is {uid} only (r6 #1).
	if out.job != nil {
		switch {
		case out.draft != nil:
			return out, fieldError("/rule/draft", "preview.draft.jobFrozen", "a past notification takes the saved rule only")
		case len(out.meta) > 0:
			for _, k := range previewMeta {
				if _, ok := out.meta[k]; ok {
					return out, fieldError("/rule/"+k, "preview.draft.jobFrozen", "a past notification takes the saved rule only")
				}
			}
		case out.uid == "":
			return out, fieldError("/firing/job", "preview.firing.needsRule", "a past notification needs the saved rule")
		}
	}
	switch {
	case out.uid == "" && out.draft == nil:
		return out, fieldError("/rule", "field.required", "uid or draft is required")
	case out.draft == nil:
		for _, k := range previewMeta {
			if _, ok := out.meta[k]; ok {
				return out, fieldError("/rule/"+k, "field.unexpected", k+" is only sent with a draft")
			}
		}
	default:
		if e := checkMeta(out.meta); e != nil {
			return out, e
		}
	}
	if v, ok := m["contactPoint"]; ok && !isNull(v) {
		if json.Unmarshal(v, &out.contactPt) != nil || out.contactPt == "" || len(out.contactPt) > 128 {
			return out, fieldError("/contactPoint", "field.type", "must be a contact point uid")
		}
	}
	if v, ok := m["integration"]; ok && !isNull(v) {
		ig, e := strictObject("/integration", v, []string{"contactPoint", "uid"})
		if e != nil {
			return out, e
		}
		var ref core.IntegrationRef
		if json.Unmarshal(ig["contactPoint"], &ref.ContactPoint) != nil || ref.ContactPoint == "" {
			return out, fieldError("/integration/contactPoint", "field.type", "must be a contact point uid")
		}
		if json.Unmarshal(ig["uid"], &ref.UID) != nil || ref.UID == "" {
			return out, fieldError("/integration/uid", "field.type", "must be an integration uid")
		}
		out.integration = &ref
	}
	return out, nil
}

// checkMeta checks a draft's members beside it: ownerTeam, title and severity required, each
// within a save's bounds.
func checkMeta(meta map[string]json.RawMessage) *reqError {
	for _, k := range []string{"ownerTeam", "title", "severity"} {
		if _, ok := meta[k]; !ok {
			return fieldError("/rule/"+k, "field.required", k+" is required with a draft")
		}
	}
	if e := stringMember(maxOwnerTeam)("/rule/ownerTeam", meta["ownerTeam"]); e != nil {
		return e
	}
	if e := stringMember(maxPreviewTitle)("/rule/title", meta["title"]); e != nil {
		return e
	}
	var sev string
	if json.Unmarshal(meta["severity"], &sev) != nil || !slices.Contains([]string{"SEV1", "SEV2", "SEV3", "SEV4"}, sev) {
		return fieldError("/rule/severity", "field.range", "severity must be SEV1, SEV2, SEV3 or SEV4")
	}
	if v, ok := meta["labels"]; ok {
		if _, e := stringMap("/rule/labels", v, maxPreviewLabels, 0); e != nil {
			return e
		}
	}
	if v, ok := meta["annotations"]; ok {
		if _, e := stringMap("/rule/annotations", v, maxPreviewAnnotations, maxPreviewAnnotation); e != nil {
			return e
		}
	}
	if v, ok := meta["notify"]; ok {
		var b bool
		if json.Unmarshal(v, &b) != nil {
			return fieldError("/rule/notify", "field.type", "must be a boolean")
		}
	}
	return nil
}

var errPreviewUnavailable = &reqError{status: http.StatusServiceUnavailable,
	body: api.ErrorBody{Code: api.Unavailable, Message: msgUnavailable, Hint: hint("reason", "store_unavailable")}}

// previewRule is the rule of a request (§4.2): the saved head read as getAlertRule reads it, or a
// draft with its members (under the saved rule's id and uid when both are sent).
func (a *alertPreviewRoutes) previewRule(ctx context.Context, req alertPreviewRequest) (core.PreviewRule, *reqError) {
	d := a.d
	var out core.PreviewRule
	if req.uid != "" {
		rule, err := d.AlertRules.GetRule(ctx, ruleRC(ctx), req.uid)
		if err == nil {
			err = readAllowed(ctx, d, core.RuleAuthzRef{ID: rule.ID, UID: rule.UID, OwnerTeam: rule.OwnerTeam})
		}
		switch {
		case errors.Is(err, core.ErrNotFound):
			return out, &reqError{status: http.StatusNotFound, body: api.ErrorBody{Code: api.NotFound, Message: msgNoRule,
				Fields: &[]api.FieldError{{Pointer: "/rule/uid", MessageKey: "rule.notFound"}}}}
		case errors.Is(err, context.Canceled):
			return out, errCancelled
		case err != nil:
			d.Logger.WarnContext(ctx, "alert_notification_preview_rule", "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
			return out, errPreviewUnavailable
		}
		var spec rulespec.Rule
		if err := json.Unmarshal(rule.Spec, &spec); err != nil {
			return out, errPreviewUnavailable
		}
		out = core.PreviewRule{ID: rule.ID, UID: rule.UID, Title: spec.Title, Severity: spec.Severity, Labels: spec.Labels,
			Annotations: spec.Annotations, Notify: spec.Notify == nil || *spec.Notify}
		if req.draft == nil {
			return out, nil
		}
	} else {
		out = core.PreviewRule{UID: "draft"}
	}
	if _, err := rulespec.ParsePreview(req.draft); err != nil {
		var ve *rulespec.ValidationError
		if !errors.As(err, &ve) {
			return out, errPreviewUnavailable
		}
		fields := make([]api.FieldError, 0, len(ve.Fields))
		for _, f := range ve.Fields {
			fields = append(fields, api.FieldError{Pointer: "/rule/draft" + f.Pointer, MessageKey: f.MessageKey})
		}
		return out, &reqError{status: http.StatusBadRequest, body: api.ErrorBody{Code: api.Invalid, Message: msgInvalidRule, Fields: &fields}}
	}
	var team string
	_ = json.Unmarshal(req.meta["ownerTeam"], &team)
	ok, err := authz.Or(d.Authz).TeamRulesWritable(ctx, ruleRC(ctx), team)
	switch {
	case err != nil:
		d.Logger.WarnContext(ctx, "alert_notification_preview_authz", "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		return out, errPreviewUnavailable
	case !ok:
		return out, &reqError{status: http.StatusForbidden, body: api.ErrorBody{Code: api.Forbidden, Message: msgForbidden,
			Hint: hint("reason", string(core.PermRuleWrite), "request_access", map[string]any{"owner_team": team})}}
	}
	out.Draft = true
	_ = json.Unmarshal(req.meta["title"], &out.Title)
	_ = json.Unmarshal(req.meta["severity"], &out.Severity)
	out.Labels, out.Annotations, out.Notify = nil, nil, true
	if v, ok := req.meta["labels"]; ok {
		_ = json.Unmarshal(v, &out.Labels)
	}
	if v, ok := req.meta["annotations"]; ok {
		_ = json.Unmarshal(v, &out.Annotations)
	}
	if v, ok := req.meta["notify"]; ok {
		_ = json.Unmarshal(v, &out.Notify)
	}
	return out, nil
}

func (a *alertPreviewRoutes) serve(w http.ResponseWriter, r *http.Request) {
	d := a.d
	w.Header().Set("Cache-Control", "no-store")
	if d.AlertPreviews == nil || d.AlertRules == nil || d.Org.IsZero() {
		WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		return
	}
	req, e := readAlertPreview(w, r)
	if e != nil {
		writeReqError(w, e)
		return
	}
	ctx := r.Context()
	rule, e := a.previewRule(ctx, req)
	if e != nil {
		writeReqError(w, e)
		return
	}
	set, err := readable(ctx, d)
	if err != nil {
		writeReqError(w, errPreviewUnavailable)
		return
	}
	in := core.AlertPreviewInput{Rule: rule, Firing: core.PreviewFiring{Job: req.job, Backtest: req.backtest}, ContactPoint: req.contactPt,
		Integration: req.integration, Readable: set}
	out, err := d.AlertPreviews.PreviewNotification(ctx, ruleRC(ctx), in)
	var pr *core.PreviewRefusal
	switch {
	case err == nil:
	case errors.As(err, &pr):
		body := api.ErrorBody{Code: api.Invalid, Message: msgInvalidPreviewReq, Fields: &[]api.FieldError{{Pointer: pr.Pointer, MessageKey: pr.Key}}}
		if pr.Status == http.StatusNotFound {
			body.Code, body.Message = api.NotFound, "not found"
		}
		if pr.Reason != "" {
			body.Hint = hint("reason", pr.Reason)
		}
		WriteErrorBody(w, pr.Status, body)
		return
	case errors.Is(err, redact.ErrPolicy):
		WriteErrorBody(w, http.StatusServiceUnavailable, api.ErrorBody{Code: api.Unavailable, Message: msgUnavailable,
			Hint: hint("reason", "redaction_policy_failed")})
		return
	case errors.Is(err, context.Canceled) && ctx.Err() != nil:
		return
	default:
		d.Logger.WarnContext(ctx, "alert_notification_preview", "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		writeReqError(w, errPreviewUnavailable)
		return
	}
	b, err := encodePreview(out, previewResponseBudget)
	if err != nil {
		d.Logger.ErrorContext(ctx, "alert_notification_preview_encode", "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		WriteError(w, http.StatusInternalServerError, api.Internal, "internal error")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(b)
}

// The JSON images of §3.4.
type (
	previewStoredJSON struct {
		Size    int64  `json:"size"`
		Sha256  string `json:"sha256"`
		Matches bool   `json:"matches"`
	}
	previewTemplateErrorJSON struct {
		Template string  `json:"template"`
		Code     string  `json:"code"`
		Line     *int    `json:"line,omitempty"`
		Col      *int    `json:"col,omitempty"`
		Message  *string `json:"message,omitempty"`
	}
	emailViewJSON struct {
		From    string   `json:"from"`
		To      []string `json:"to"`
		Cc      []string `json:"cc"`
		Subject string   `json:"subject"`
		Text    string   `json:"text"`
		HTML    string   `json:"html"`
	}
	pushViewJSON struct {
		Body     string `json:"body"`
		URL      string `json:"url"`
		Sev      int    `json:"sev"`
		Test     bool   `json:"test"`
		Resolved bool   `json:"resolved"`
	}
	previewPayloadJSON struct {
		Kind string `json:"kind"`
		Raw  string `json:"raw"`
		View any    `json:"view,omitempty"`
	}
	previewIntegrationJSON struct {
		UID       string                     `json:"uid"`
		Kind      string                     `json:"kind"`
		Status    string                     `json:"status"`
		Reason    *string                    `json:"reason"`
		Sent      bool                       `json:"sent"`
		Withheld  int                        `json:"withheld"`
		Members   *int                       `json:"members"`
		Fallback  *string                    `json:"fallback"`
		Stored    *previewStoredJSON         `json:"stored"`
		Errors    []previewTemplateErrorJSON `json:"errors"`
		Kept      int                        `json:"kept"`
		Truncated int                        `json:"truncated"`
		Size      *int                       `json:"size"`
		Sha256    *string                    `json:"sha256"`
		Payload   *previewPayloadJSON        `json:"payload"`
	}
	previewContactPointJSON struct {
		UID  string `json:"uid"`
		Name string `json:"name"`
	}
	previewTargetJSON struct {
		RouteID      *string                  `json:"routeId"`
		RoutePath    []string                 `json:"routePath"`
		ContactPoint *previewContactPointJSON `json:"contactPoint"`
		Integrations []json.RawMessage        `json:"integrations"`
	}
	alertPreviewJSON struct {
		RenderedAt         int64               `json:"renderedAt"`
		Identity           string              `json:"identity"`
		Notify             bool                `json:"notify"`
		Source             string              `json:"source"`
		Status             string              `json:"status"`
		Alerts             int                 `json:"alerts"`
		PolicyVersion      *int64              `json:"policyVersion"`
		GroupIDPlaceholder bool                `json:"groupIdPlaceholder"`
		Truncated          bool                `json:"truncated"`
		Targets            []previewTargetJSON `json:"targets"`
	}
)

func optString(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// integrationJSON is an entry without its payload.
func integrationJSON(pi core.PreviewIntegration) previewIntegrationJSON {
	out := previewIntegrationJSON{UID: pi.UID, Kind: pi.Kind, Status: pi.Status, Reason: optString(pi.Reason), Sent: pi.Sent, Withheld: pi.Withheld,
		Members: pi.Members, Fallback: optString(pi.Fallback), Errors: make([]previewTemplateErrorJSON, 0, len(pi.Errors)), Kept: pi.Kept,
		Truncated: pi.Truncated, Size: pi.Size, Sha256: optString(pi.Sha256)}
	if pi.Stored != nil {
		out.Stored = &previewStoredJSON{Size: pi.Stored.Size, Sha256: pi.Stored.Sha256, Matches: pi.Stored.Matches}
	}
	for _, e := range pi.Errors {
		ej := previewTemplateErrorJSON{Template: e.Template, Code: e.Code, Message: e.Message}
		if e.Line > 0 {
			l := e.Line
			ej.Line = &l
		}
		if e.Col > 0 {
			c := e.Col
			ej.Col = &c
		}
		out.Errors = append(out.Errors, ej)
	}
	return out
}

// payloadOf is a rendered body as the API shows it: raw as is (push base64) with the email's and
// the push's view; ok false when the body does not read back.
func payloadOf(kind string, body []byte) (*previewPayloadJSON, bool) {
	switch kind {
	case "email":
		v, err := email.View(body)
		if err != nil {
			return nil, false
		}
		return &previewPayloadJSON{Kind: kind, Raw: string(body), View: emailViewJSON{From: v.From, To: v.To, Cc: v.Cc, Subject: v.Subject,
			Text: v.Text, HTML: v.HTML}}, true
	case "push":
		e, err := push.DecodeEnvelope(body)
		if err != nil {
			return nil, false
		}
		return &previewPayloadJSON{Kind: kind, Raw: base64.StdEncoding.EncodeToString(body), View: pushViewJSON{Body: e.Body, URL: e.URL,
			Sev: int(e.Sev), Test: e.Flags&push.FlagTest != 0, Resolved: e.Flags&push.FlagResolved != 0}}, true
	}
	return &previewPayloadJSON{Kind: kind, Raw: string(body)}, true
}

// encodePreview serializes out within budget bytes (§3.4): the envelope, then each entry in order
// while the bytes so far, the entry and previewStub for each entry after it fit; an entry that
// does not fit is deferred, and one that could not fit even alone is too_large response_budget.
func encodePreview(out core.AlertPreview, budget int) ([]byte, error) {
	env := alertPreviewJSON{RenderedAt: out.RenderedAt.UnixMilli(), Identity: out.Identity, Notify: out.Notify, Source: out.Source,
		Status: out.Status, Alerts: out.Alerts, PolicyVersion: out.PolicyVersion, GroupIDPlaceholder: out.GroupIDPlaceholder,
		Truncated: out.Truncated, Targets: make([]previewTargetJSON, 0, len(out.Targets))}
	total := 0
	for _, t := range out.Targets {
		tj := previewTargetJSON{RouteID: t.RouteID, RoutePath: t.RoutePath, Integrations: make([]json.RawMessage, 0, len(t.Integrations))}
		if t.ContactPoint != nil {
			tj.ContactPoint = &previewContactPointJSON{UID: t.ContactPoint.UID, Name: t.ContactPoint.Name}
		}
		if tj.RoutePath == nil {
			tj.RoutePath = []string{}
		}
		env.Targets = append(env.Targets, tj)
		total += len(t.Integrations)
	}
	head, err := json.Marshal(env)
	if err != nil {
		return nil, err
	}
	used := len(head)
	left := total
	for ti, t := range out.Targets {
		for _, pi := range t.Integrations {
			left--
			ij := integrationJSON(pi)
			stub := ij
			stub.Errors = []previewTemplateErrorJSON{}
			var raw json.RawMessage
			if pi.Body != nil {
				p, ok := payloadOf(pi.Kind, pi.Body)
				if !ok {
					ij.Status, ij.Reason, ij.Size, ij.Sha256 = core.PreviewStatusFailed, optString("render_failed"), nil, nil
				}
				ij.Payload = p
			}
			full, err := json.Marshal(ij)
			if err != nil {
				return nil, err
			}
			reserve := previewStub*left + 1 // the separator
			switch {
			case used+len(full)+reserve <= budget:
				raw = full
			case len(head)+len(full)+previewStub*(total-1)+total > budget:
				stub.Status, stub.Reason = core.PreviewStatusTooLarge, optString("response_budget")
				if raw, err = json.Marshal(stub); err != nil {
					return nil, err
				}
			default:
				stub.Status, stub.Reason = core.PreviewStatusDeferred, nil
				if raw, err = json.Marshal(stub); err != nil {
					return nil, err
				}
			}
			used += len(raw) + 1
			env.Targets[ti].Integrations = append(env.Targets[ti].Integrations, raw)
		}
	}
	return json.Marshal(env)
}
