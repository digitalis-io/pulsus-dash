package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// The rule preview route (#528 §3.6): POST /api/dash/v1/alerting/rules/preview plans a draft's
// condition ref as the evaluator's tick does (pdbsource.PlanWith, interactive class) and runs that
// exact text as a range query over the window on the rule's own step grid. Hand-written like the
// rule routes, so the draft's raw bytes reach the strict validator; described in api/openapi.yaml
// (previewAlertRule) and excluded from the generated server. Every refusal before step 7 makes no
// PulsusDB call. It answers no verdict: the backtest is #627.
const (
	rulePreviewRoute = rulesRoute + "/preview"
	// maxRulePreviewBody bounds a preview body (§3.6 step 1).
	maxRulePreviewBody = 256 << 10
	// maxPreviewStepMs is the largest step a preview runs at: 7 d (§3.6 step 3).
	maxPreviewStepMs = 604_800_000
	// previewTimeout is a preview's deadline, the data routes' default.
	previewTimeout = defaultTimeoutMs * time.Millisecond
	// previewRequestID is the request id of a preview's PulsusDB calls (§3.6 step 5).
	previewRequestID = "alert/preview"
)

// jsonInteger is a JSON integer spelling: no fraction and no exponent.
var jsonInteger = regexp.MustCompile(`^-?(0|[1-9][0-9]*)$`)

// previewRoutes serves the preview route over the gateway's PulsusDB client and the evaluator's
// planner.
type previewRoutes struct {
	q   *dataRoutes
	src *pdbsource.Source
	h   *historyRoutes
}

func (p *previewRoutes) mount(r interface {
	Post(pattern string, h http.HandlerFunc)
	Get(pattern string, h http.HandlerFunc)
}) {
	r.Post(rulePreviewRoute, p.serve)
	r.Get(eventRoute+"/series", p.eventSeries)
}

// rulePreviewRequest is a decoded body of step 1.
type rulePreviewRequest struct {
	draft    json.RawMessage
	from, to int64
}

// bodyKey is one member of a strict request body: its name, whether it is required, and its
// check (nil: any JSON value), run as the member is read.
type bodyKey struct {
	name     string
	required bool
	check    func(pointer string, v json.RawMessage) *reqError
}

// integerMember checks a JSON integer member (integerOf).
func integerMember(pointer string, v json.RawMessage) *reqError {
	_, e := integerOf(pointer, v)
	return e
}

// readMembers reads a strict request body (#528 §3.6 step 1, #578 §3.3 step 1): at most max
// bytes (413), one JSON object whose members are keys, each at most once (field.duplicate),
// each checked as it is read (an unknown member is field.unknown), the required ones present
// (field.required). It answers the members' raw values by name.
func readMembers(w http.ResponseWriter, r *http.Request, max int64, keys []bodyKey) (map[string]json.RawMessage, *reqError) {
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, max))
	if err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			return nil, &reqError{status: http.StatusRequestEntityTooLarge,
				body: api.ErrorBody{Code: api.Invalid, Message: "request body too large"}}
		}
		return nil, fieldError("", "body.invalid", "the body is not a JSON object")
	}
	bodyInvalid := fieldError("", "body.invalid", "the body is not a JSON object")
	dec := json.NewDecoder(bytes.NewReader(b))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return nil, bodyInvalid
	}
	out := map[string]json.RawMessage{}
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return nil, bodyInvalid
		}
		key, _ := tok.(string)
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			return nil, bodyInvalid
		}
		p := "/" + key
		if _, seen := out[key]; seen {
			return nil, fieldError(p, "field.duplicate", "repeated field")
		}
		i := slices.IndexFunc(keys, func(k bodyKey) bool { return k.name == key })
		if i < 0 {
			return nil, fieldError(p, "field.unknown", "unknown field")
		}
		if c := keys[i].check; c != nil {
			if e := c(p, v); e != nil {
				return nil, e
			}
		}
		out[key] = v
	}
	if _, err := dec.Token(); err != nil { // '}'
		return nil, bodyInvalid
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, bodyInvalid
	}
	for _, k := range keys {
		if _, ok := out[k.name]; k.required && !ok {
			return nil, fieldError("/"+k.name, "field.required", k.name+" is required")
		}
	}
	return out, nil
}

// previewKeys are the preview body's members: exactly draft, from and to, from and to JSON
// integers.
var previewKeys = []bodyKey{{"draft", true, nil}, {"from", true, integerMember}, {"to", true, integerMember}}

// readPreviewBody is step 1: at most 256 KiB, exactly the keys draft, from and to.
func readPreviewBody(w http.ResponseWriter, r *http.Request) (rulePreviewRequest, *reqError) {
	m, e := readMembers(w, r, maxRulePreviewBody, previewKeys)
	if e != nil {
		return rulePreviewRequest{}, e
	}
	from, _ := integerOf("/from", m["from"])
	to, _ := integerOf("/to", m["to"])
	return rulePreviewRequest{draft: m["draft"], from: from, to: to}, nil
}

// integerOf is a JSON integer member: field.type when it is not one, field.range past int64.
func integerOf(pointer string, v json.RawMessage) (int64, *reqError) {
	s := string(bytes.TrimSpace(v))
	if !jsonInteger.MatchString(s) {
		return 0, fieldError(pointer, "field.type", "must be an integer")
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return 0, fieldError(pointer, "field.range", "out of range")
	}
	return n, nil
}

// draftFields is a draft refusal: its fields under /draft.
func draftFields(fields []rulespec.FieldError) *reqError {
	out := make([]api.FieldError, 0, len(fields))
	for _, f := range fields {
		out = append(out, api.FieldError{Pointer: "/draft" + f.Pointer, MessageKey: f.MessageKey})
	}
	return &reqError{status: http.StatusBadRequest, body: api.ErrorBody{Code: api.Invalid, Message: msgInvalidRule, Fields: &out}}
}

// condQuery is the index and query of the rule's condition ref (Parse checked it names one).
func condQuery(r rulespec.Rule) (int, rulespec.Query) {
	if r.Condition.Ref != nil {
		for i, q := range r.Queries {
			if q.Ref == *r.Condition.Ref {
				return i, q
			}
		}
	}
	return 0, rulespec.Query{}
}

// dataLang is the rule's data language: its first PromQL or LogQL query's.
func dataLang(r rulespec.Rule) string {
	for _, q := range r.Queries {
		if q.Lang == "promql" || q.Lang == "logql" {
			return q.Lang
		}
	}
	return ""
}

// queryPointer is the draft pointer of a ref's text.
func queryPointer(r rulespec.Rule, ref string) string {
	for i, q := range r.Queries {
		if q.Ref == ref {
			return "/draft/queries/" + strconv.Itoa(i) + "/text"
		}
	}
	i, _ := condQuery(r)
	return "/draft/queries/" + strconv.Itoa(i) + "/text"
}

// windowStep is step 3: the window's bounds for the rule's language, the candidate step (the
// condition ref's planStepMs, else the interval) at most 7 d, and its grid at most 11 000 steps.
// A class floor can only raise the planned step, so a candidate grid within the cap stays within.
func windowStep(rule rulespec.Rule, lang string, from, to int64) *reqError {
	maxTo := int64(maxTimeMs)
	if lang == "logql" {
		maxTo = maxLogTimeMs
	}
	if e := firstError(rangeIf(from < 0, "/from", "from must be at least 0"),
		rangeIf(from >= to, "/to", "to must be after from"), rangeIf(to > maxTo, "/to", "to is out of range")); e != nil {
		return e
	}
	i, q := condQuery(rule)
	step, pointer := rulespec.DurationSeconds(rule.Interval)*1000, "/draft/interval"
	if q.PlanStepMs != nil {
		step, pointer = *q.PlanStepMs, "/draft/queries/"+strconv.Itoa(i)+"/planStepMs"
	}
	if step > maxPreviewStepMs {
		return fieldError(pointer, "rule.preview.stepTooLarge", "the step is over 7 d")
	}
	if _, err := pulsusdb.ExactGrid(from, to, step); err != nil {
		return fieldError("/from", "range.too_long", "the window needs more than 11000 steps")
	}
	return nil
}

// previewPlannedJSON is PromPreviewPlanned or LogPreviewPlanned.
type previewPlannedJSON struct {
	Language    string `json:"language"`
	Query       string `json:"query"`
	Expanded    string `json:"expanded"`
	StepMs      int64  `json:"stepMs"`
	RateApplied *bool  `json:"rateApplied,omitempty"`
	Bytes       int    `json:"bytes"`
}

func (p *previewRoutes) serve(w http.ResponseWriter, r *http.Request) {
	body, e := readPreviewBody(w, r)
	if e != nil {
		writeReqError(w, e)
		return
	}
	// Step 2: the draft, every pass of a save.
	rule, err := rulespec.ParsePreview(body.draft)
	if err != nil {
		var ve *rulespec.ValidationError
		if errors.As(err, &ve) {
			writeReqError(w, draftFields(ve.Fields))
			return
		}
		p.q.d.Logger.ErrorContext(r.Context(), "rule_preview", "error", err.Error(), "request_id", rcFrom(r.Context()).RequestID)
		WriteError(w, http.StatusInternalServerError, api.Internal, "internal error")
		return
	}
	p.run(w, r, rule, body.from, body.to)
}

// run is steps 3 to 8 of §3.6 for a rule over [from, to): a draft's, or the stored one of an event (#792).
func (p *previewRoutes) run(w http.ResponseWriter, r *http.Request, rule rulespec.Rule, from, to int64) {
	lang := dataLang(rule)
	// Step 3: the window and the step, before any read.
	if e := windowStep(rule, lang, from, to); e != nil {
		writeReqError(w, e)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), previewTimeout)
	defer cancel()
	// Step 4: the organisation's bindings under RLS, the draft's binding, the data scope.
	rc, binding, e := p.requestCtx(ctx, rule)
	if e != nil {
		writeReqError(w, e)
		return
	}
	if p.q.d.PulsusDB == nil || p.src == nil {
		writeReqError(w, p.q.failure(ctx, &pulsusdb.Error{Kind: pulsusdb.KindConfig}))
		return
	}
	// Step 5: the tick's plan of the condition ref, in the interactive class.
	interval := time.Duration(rulespec.DurationSeconds(rule.Interval)) * time.Second
	er := &eval.Rule{Org: rc.Org, UID: "preview", Spec: rule, Interval: interval, Binding: binding.ID, Tenant: binding, Notify: true}
	planned, err := p.src.PlanWith(ctx, er, rc)
	if err != nil {
		writeReqError(w, p.planFailure(ctx, rule, err))
		return
	}
	// Step 6: the exact grid of the planned step.
	grid, err := pulsusdb.ExactGrid(from, to, planned.StepMs)
	if err != nil {
		writeReqError(w, fieldError("/from", "range.too_long", "the window needs more than 11000 steps"))
		return
	}
	if lang == "logql" && grid.End > maxLogTimeMs {
		writeReqError(w, fieldError("/to", "field.range", "to is out of range"))
		return
	}
	// Step 7: the planned text byte for byte on that grid.
	head := streamHead{planned: p.plannedJSON(planned), window: windowJSON(from, to)}
	pointer := queryPointer(rule, planned.Ref)
	p.q.d.Logger.DebugContext(ctx, "rule_preview", "tenant", binding.Slug, "lang", planned.Lang, "step_ms", planned.StepMs,
		"points", (grid.End-grid.Start)/grid.Step+1, "request_id", rcFrom(r.Context()).RequestID)
	if planned.Lang == "logql" {
		res, err := p.q.d.PulsusDB.LogQueryRange(ctx, rc, pulsusdb.LogRangeQuery{Query: planned.Query, Grid: grid,
			Window: pulsusdb.LogWindow{LoNs: from * 1_000_000, HiNs: to * 1_000_000}, Limit: 1, Direction: pulsusdb.Backward})
		if err != nil {
			writeReqError(w, p.runFailure(ctx, err, pointer))
			return
		}
		if res.Series == nil {
			writeReqError(w, fieldError(pointer, "rule.preview.notMetric", "the query answers log lines, not a metric"))
			return
		}
		defer func() { _ = res.Series.Close() }()
		p.answer(w, r, rc, head, res.Series, grid, pointer)
		return
	}
	rs, err := p.q.d.PulsusDB.QueryRange(ctx, rc, pulsusdb.RangeQuery{Query: planned.Query,
		Start: time.UnixMilli(grid.Start), End: time.UnixMilli(grid.End), StepMs: grid.Step, Timeout: previewTimeout})
	if err != nil {
		writeReqError(w, p.runFailure(ctx, err, pointer))
		return
	}
	defer func() { _ = rs.Close() }()
	p.answer(w, r, rc, head, rs, grid, pointer)
}

// answer is step 8: the range encoder from the first series on.
func (p *previewRoutes) answer(w http.ResponseWriter, r *http.Request, rc *core.RequestCtx, h streamHead, src frameSource,
	grid pulsusdb.Grid, pointer string) {
	first, err := nextSeries(src)
	if err != nil && !errors.Is(err, io.EOF) {
		writeReqError(w, p.runFailure(r.Context(), err, pointer))
		return
	}
	p.q.stream(w, r, rc, h, src, grid, first, "rule_preview_stream_aborted")
}

// requestCtx is step 4: the draft's binding among the organisation's (its tenant, else the first
// by slug, as a tick resolves it: eval.ResolveBinding), and the preview's request context, which
// the data scope must cover (T16-036: the full tenant only until T10, as rules.ScopeGate).
func (p *previewRoutes) requestCtx(ctx context.Context, rule rulespec.Rule) (*core.RequestCtx, core.TenantBinding, *reqError) {
	d := p.q.d
	unavailable := &reqError{status: http.StatusServiceUnavailable, body: api.ErrorBody{Code: api.Unavailable, Message: msgUnavailable}}
	if d.Bootstrap == nil {
		return nil, core.TenantBinding{}, unavailable
	}
	view, err := d.Bootstrap(ctx)
	if err != nil {
		switch {
		case errors.Is(ctx.Err(), context.Canceled):
			return nil, core.TenantBinding{}, errCancelled
		case ctx.Err() != nil:
			status, body, _ := upstreamError(context.DeadlineExceeded)
			return nil, core.TenantBinding{}, &reqError{status: status, body: body}
		}
		d.Logger.WarnContext(ctx, "rule_preview", "error", err.Error())
		return nil, core.TenantBinding{}, unavailable
	}
	binding, ok := eval.ResolveBinding(rule.Tenant, view.Bindings)
	if !ok {
		return nil, core.TenantBinding{}, fieldError("/draft/tenant", "rule.tenant.unknown", "no tenant binding of the organisation has this slug")
	}
	rc := dataRequestCtxFrom(ctx, core.TenantCtx{Org: view.Org.ID, Binding: binding})
	rc.Org, rc.RequestID = view.Org.ID, previewRequestID
	if full, _, err := rc.Scope.AnnotationScope(); err != nil || !full {
		return nil, core.TenantBinding{}, &reqError{status: http.StatusForbidden, body: api.ErrorBody{Code: api.ScopeDenied, Message: msgScopeDenied}}
	}
	return rc, binding, nil
}

// planFailure is a PlanWith error: a refusal at its query's text; a metric types read the
// tenant's interactive lane refused (busy or rate limited, wrapped in ErrTypesUnavailable) as that
// refusal, 429 with Retry-After; else the read's failure.
func (p *previewRoutes) planFailure(ctx context.Context, rule rulespec.Rule, err error) *reqError {
	var pe *pdbsource.PlanError
	var de *pulsusdb.Error
	switch {
	case errors.As(err, &pe):
		return fieldError(queryPointer(rule, pe.Ref), pe.Key, pe.Message)
	case errors.As(err, &de) && (de.Kind == pulsusdb.KindBusy || de.Kind == pulsusdb.KindRateLimited):
		return p.q.failure(ctx, de)
	case errors.Is(err, pdbsource.ErrTypesUnavailable):
		return &reqError{status: http.StatusServiceUnavailable, body: api.ErrorBody{Code: api.Unavailable,
			Message: "metric types unavailable", Hint: hint("reason", "metric_types_unavailable")}}
	}
	return p.q.failure(ctx, err)
}

// runFailure is a failed range read; a refused query points at the condition ref's text.
func (p *previewRoutes) runFailure(ctx context.Context, err error, pointer string) *reqError {
	e := p.q.failure(ctx, err)
	if e != errCancelled && e.body.Fields != nil {
		fs := *e.body.Fields
		out := make([]api.FieldError, 0, len(fs))
		for _, f := range fs {
			if f.Pointer == "/query" {
				f.Pointer = pointer
			}
			out = append(out, f)
		}
		e.body.Fields = &out
	}
	return e
}

// plannedJSON is the planned member: PromPreviewPlanned or LogPreviewPlanned.
func (p *previewRoutes) plannedJSON(pl pdbsource.Planned) []byte {
	out := previewPlannedJSON{Language: pl.Lang, Query: pl.Query, Expanded: pl.Expanded, StepMs: pl.StepMs, Bytes: pl.Bytes}
	if pl.Lang == "promql" {
		applied := pl.RateApplied
		out.RateApplied = &applied
	}
	b, err := json.Marshal(out)
	if err != nil {
		// Strings and integers always marshal.
		return []byte(`null`)
	}
	return b
}

// windowJSON is the window member: the window asked for, before alignment.
func windowJSON(from, to int64) []byte {
	b := append([]byte(`{"from":`), strconv.FormatInt(from, 10)...)
	b = append(b, `,"to":`...)
	b = append(b, strconv.FormatInt(to, 10)...)
	return append(b, '}')
}

// eventSeries is GET …/events/{rule}/{instance}/{at}/series (#792 §3.4): the series of the rule's version
// that the event began under. The stored spec is decoded as the evaluator decodes it, not checked as a
// save would: a rule of an older release still has its chart.
func (p *previewRoutes) eventSeries(w http.ResponseWriter, r *http.Request) {
	from, ok := timeParam(r.URL.Query(), "from")
	if !ok || from == nil {
		writeReqError(w, queryFail("from"))
		return
	}
	to, ok := timeParam(r.URL.Query(), "to")
	if !ok || to == nil {
		writeReqError(w, queryFail("to"))
		return
	}
	if !p.h.available(w) {
		return
	}
	ctx := r.Context()
	q, ok := p.h.eventLookup(r)
	if !ok {
		p.h.fail(ctx, w, "event series", core.ErrNotFound)
		return
	}
	v, err := p.h.d.AlertHistory.EventRule(ctx, ruleRC(ctx), q)
	if err != nil {
		p.h.fail(ctx, w, "event series", err)
		return
	}
	rule, err := rulespec.Decode(v.Spec, v.SchemaVersion)
	if err != nil {
		p.h.encodeFailed(ctx, w, err)
		return
	}
	p.run(w, r, rule, from.UnixMilli(), to.UnixMilli())
}
