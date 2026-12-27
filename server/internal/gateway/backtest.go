package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/backtestinc"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// The backtest routes (#578 §3.3, T16 §4.5). POST /api/dash/v1/alerting/backtest reads one chunk
// of a backtest: the draft's condition ref planned as the preview plans it (PlanWith) and read as
// a range query on the rule's grid (the evaluator's offset grid of a saved rule, the epoch grid of
// a draft), in the backtest class (T16-010: the interactive lane and budget, never alerting).
// POST …/backtest/context routes the backtest's series through the notification policy and reads
// the incident history of their entities. Both are hand-written (strict bodies), described in
// api/openapi.yaml and excluded from the generated server; both need alert.rule.write on the
// owner team. Every refusal before the read makes no PulsusDB call.
const (
	backtestRoute        = "/api/dash/v1/alerting/backtest"
	backtestContextRoute = backtestRoute + "/context"
	// maxBacktestBody and maxBacktestContextBody bound the bodies (step 1).
	maxBacktestBody        = 256 << 10
	maxBacktestContextBody = 1 << 20
	// maxBacktestPoints bounds a chunk's grid (step 4).
	maxBacktestPoints = 10_000
	// maxBacktestSeries is the series a chunk keeps (step 8).
	maxBacktestSeries = 500
	// maxPastMs bounds pastMs: 365 d.
	maxPastMs = 31_536_000_000
	// backtestTimeout is a chunk's deadline (step 7), sent to PulsusDB too: the browser gives a
	// read up after as long (#814), so none that nobody waits for runs on.
	backtestTimeout = 10 * time.Second
	// backtestRequestID is the request id of a backtest's PulsusDB calls (step 5).
	backtestRequestID = "alert/backtest"
	// seriesCapWarning is the completeness warning of a chunk cut at maxBacktestSeries.
	seriesCapWarning = "backtest.series_cap"
	// The context route's bounds.
	maxOwnerTeam     = 128
	maxBacktestTitle = 200
	maxContextLabels = 64
	maxContextSeries = maxBacktestSeries + 1 // the series, then the placeholder
	// incidentLeadMs widens the incident read before the window (T16 §4.5 step 3).
	incidentLeadMs = 30 * 60 * 1000
	// incidentLimit bounds the incidents read.
	incidentLimit = 1000
)

// rangeReader is what a backtest reads through: the PulsusDB client's range reads.
type rangeReader interface {
	QueryRange(ctx context.Context, rc *core.RequestCtx, q pulsusdb.RangeQuery) (*pulsusdb.ResultStream, error)
	LogQueryRange(ctx context.Context, rc *core.RequestCtx, q pulsusdb.LogRangeQuery) (*pulsusdb.LogResult, error)
}

// backtestReader is the reader over the gateway's client (a test seam records it).
var backtestReader = func(c *pulsusdb.Client) rangeReader { return c }

// backtestRoutes serves both routes over the preview's planner and request context.
type backtestRoutes struct {
	*previewRoutes
	incidents core.IncidentSource
}

// newBacktestRoutes is the routes over p; Deps.Incidents nil is backtestinc.Unavailable.
func newBacktestRoutes(p *previewRoutes) *backtestRoutes {
	inc := p.q.d.Incidents
	if inc == nil {
		inc = backtestinc.Unavailable{}
	}
	return &backtestRoutes{previewRoutes: p, incidents: inc}
}

func (b *backtestRoutes) mount(r interface {
	Post(pattern string, h http.HandlerFunc)
}) {
	r.Post(backtestRoute, b.serve)
	r.Post(backtestContextRoute, b.serveContext)
}

// stringMember checks a JSON string member of 1 to max bytes: field.type, else field.range.
func stringMember(max int) func(string, json.RawMessage) *reqError {
	return func(p string, v json.RawMessage) *reqError {
		var s string
		if err := json.Unmarshal(v, &s); err != nil {
			return fieldError(p, "field.type", "must be a string")
		}
		if s == "" || len(s) > max {
			return fieldError(p, "field.range", "must be 1 to "+strconv.Itoa(max)+" bytes")
		}
		return nil
	}
}

// backtestKeys are the backtest body's members (step 1).
var backtestKeys = []bodyKey{
	{"draft", true, nil}, {"ownerTeam", true, stringMember(maxOwnerTeam)}, {"from", true, integerMember},
	{"to", true, integerMember}, {"ruleUid", false, stringMember(maxOwnerTeam)}, {"pastMs", false, integerMember},
}

// backtestRequest is a decoded backtest body.
type backtestRequest struct {
	draft     json.RawMessage
	ownerTeam string
	from, to  int64
	ruleUID   string // "" = a draft
	pastMs    int64  // 0 = none
}

// readBacktestBody is step 1: at most 256 KiB, the members of backtestKeys, pastMs in
// [1, 365 d].
func readBacktestBody(w http.ResponseWriter, r *http.Request) (backtestRequest, *reqError) {
	m, e := readMembers(w, r, maxBacktestBody, backtestKeys)
	if e != nil {
		return backtestRequest{}, e
	}
	out := backtestRequest{draft: m["draft"]}
	_ = json.Unmarshal(m["ownerTeam"], &out.ownerTeam)
	out.from, _ = integerOf("/from", m["from"])
	out.to, _ = integerOf("/to", m["to"])
	if v, ok := m["ruleUid"]; ok {
		_ = json.Unmarshal(v, &out.ruleUID)
	}
	if v, ok := m["pastMs"]; ok {
		out.pastMs, _ = integerOf("/pastMs", v)
		if out.pastMs < 1 || out.pastMs > maxPastMs {
			return backtestRequest{}, fieldError("/pastMs", "field.range", "pastMs must be between 1 and 31536000000")
		}
	}
	return out, nil
}

// errNoRule is a ruleUid that is unknown or that the caller may not read (step 3).
var errNoRule = &reqError{status: http.StatusNotFound, body: api.ErrorBody{Code: api.NotFound, Message: msgNoRule,
	Fields: &[]api.FieldError{{Pointer: "/ruleUid", MessageKey: "rule.notFound"}}}}

// errBacktestUnavailable is a store or authoriser that failed.
var errBacktestUnavailable = &reqError{status: http.StatusServiceUnavailable,
	body: api.ErrorBody{Code: api.Unavailable, Message: msgUnavailable}}

// writable is step 3: alert.rule.write on the owner team (403 with request_access owner_team;
// 503 when the authoriser fails, never allowed).
func (b *backtestRoutes) writable(ctx context.Context, team string) *reqError {
	ok, err := authz.Or(b.q.d.Authz).TeamRulesWritable(ctx, ruleRC(ctx), team)
	if err != nil {
		b.q.d.Logger.WarnContext(ctx, "alert_backtest_authz", "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		return errBacktestUnavailable
	}
	if !ok {
		access := map[string]any{"owner_team": team}
		return &reqError{status: http.StatusForbidden, body: api.ErrorBody{Code: api.Forbidden, Message: msgForbidden,
			Hint: hint("reason", string(core.PermRuleWrite), "request_access", access)}}
	}
	return nil
}

// savedRule is step 3's rule read: the rule of uid in the organisation, as getAlertRule reads
// it, and readable by the caller (unknown or unreadable: 404 at /ruleUid).
func (b *backtestRoutes) savedRule(ctx context.Context, uid string) (core.AlertRule, *reqError) {
	d := b.q.d
	if d.AlertRules == nil || d.Org.IsZero() {
		return core.AlertRule{}, errBacktestUnavailable
	}
	rule, err := d.AlertRules.GetRule(ctx, ruleRC(ctx), uid)
	if err == nil {
		err = readAllowed(ctx, d, core.RuleAuthzRef{ID: rule.ID, UID: rule.UID, OwnerTeam: rule.OwnerTeam})
	}
	switch {
	case err == nil:
		return rule, nil
	case errors.Is(err, core.ErrNotFound):
		return core.AlertRule{}, errNoRule
	case errors.Is(err, context.Canceled):
		return core.AlertRule{}, errCancelled
	}
	d.Logger.WarnContext(ctx, "alert_backtest_rule", "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
	return core.AlertRule{}, errBacktestUnavailable
}

// writeNoTicks is step 4's answer for a chunk with no tick of the grid, whatever the Accept: DSF
// has no zero-length grid.
func writeNoTicks(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Pulsus-Ticks", "0")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`{"ticks":0}`))
}

func (b *backtestRoutes) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Add("Vary", "Accept")
	// Step 1: the body.
	body, e := readBacktestBody(w, r)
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
		b.q.d.Logger.ErrorContext(r.Context(), "alert_backtest", "error", err.Error(), "request_id", rcFrom(r.Context()).RequestID)
		WriteError(w, http.StatusInternalServerError, api.Internal, "internal error")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), backtestTimeout)
	defer cancel()
	// Step 3: write on the owner team; a saved rule read as getAlertRule reads it.
	if e := b.writable(ctx, body.ownerTeam); e != nil {
		writeReqError(w, e)
		return
	}
	interval := time.Duration(rulespec.DurationSeconds(rule.Interval)) * time.Second
	var offset time.Duration
	uid := "backtest"
	if body.ruleUID != "" {
		saved, e := b.savedRule(ctx, body.ruleUID)
		if e != nil {
			writeReqError(w, e)
			return
		}
		offset, uid = eval.OffsetOf(saved.ID, interval), saved.UID
	}
	// Step 4: the grid, before any read.
	grid, e := backtestGrid(rule, body, interval, offset)
	if e != nil {
		writeReqError(w, e)
		return
	}
	if grid.Step == 0 {
		writeNoTicks(w)
		return
	}
	// Step 5: the binding and the data scope, as the preview's; the backtest class.
	rc, binding, e := b.requestCtx(ctx, rule)
	if e != nil {
		writeReqError(w, e)
		return
	}
	rc.Priority, rc.RequestID = core.PriorityBacktest, backtestRequestID
	if b.q.d.PulsusDB == nil || b.src == nil {
		writeReqError(w, b.q.failure(ctx, &pulsusdb.Error{Kind: pulsusdb.KindConfig}))
		return
	}
	// Step 6: the tick's plan of the condition ref.
	er := &eval.Rule{Org: rc.Org, UID: uid, Spec: rule, Interval: interval, Binding: binding.ID, Tenant: binding, Notify: true}
	planned, err := b.src.PlanWith(ctx, er, rc)
	if err != nil {
		writeReqError(w, b.planFailure(ctx, rule, err))
		return
	}
	// Step 7: the planned text on the grid, shifted back by pastMs.
	read := pulsusdb.Grid{Start: grid.Start - body.pastMs, End: grid.End - body.pastMs, Step: grid.Step}
	pointer := queryPointer(rule, planned.Ref)
	head := streamHead{planned: appendPlanned(nil, promplan.PlannedWire{Query: planned.Query, Expanded: planned.Expanded,
		Bytes: planned.Bytes, ValueType: "unknown", RateApplied: planned.RateApplied, StepMs: planned.StepMs})}
	b.q.d.Logger.DebugContext(ctx, "alert_backtest", "tenant", binding.Slug, "lang", planned.Lang, "step_ms", read.Step,
		"points", (read.End-read.Start)/read.Step+1, "past_ms", body.pastMs, "saved", body.ruleUID != "",
		"request_id", rcFrom(r.Context()).RequestID)
	reader := backtestReader(b.q.d.PulsusDB)
	if planned.Lang == "logql" {
		res, err := reader.LogQueryRange(ctx, rc, pulsusdb.LogRangeQuery{Query: planned.Query, Grid: read,
			// The grid's own bounds: from and to need not lie on a tick (#814).
			Window: pulsusdb.LogWindow{LoNs: read.Start * 1_000_000, HiNs: read.End * 1_000_000},
			Limit:  1, Direction: pulsusdb.Backward})
		if err != nil {
			writeReqError(w, b.runFailure(ctx, err, pointer))
			return
		}
		if res.Series == nil {
			writeReqError(w, fieldError(pointer, "rule.preview.notMetric", "the query answers log lines, not a metric"))
			return
		}
		defer func() { _ = res.Series.Close() }()
		b.answerChunk(w, r, rc, head, res.Series, read, pointer)
		return
	}
	rs, err := reader.QueryRange(ctx, rc, pulsusdb.RangeQuery{Query: planned.Query,
		Start: time.UnixMilli(read.Start), End: time.UnixMilli(read.End), StepMs: read.Step, Timeout: backtestTimeout})
	if err != nil {
		writeReqError(w, b.runFailure(ctx, err, pointer))
		return
	}
	defer func() { _ = rs.Close() }()
	b.answerChunk(w, r, rc, head, rs, read, pointer)
}

// backtestGrid is step 4: the window's bounds, pastMs, and the rule's ticks in [from, to] on
// its grid (offset, interval), at most maxBacktestPoints. A zero Grid is a chunk with no tick.
func backtestGrid(rule rulespec.Rule, body backtestRequest, interval, offset time.Duration) (pulsusdb.Grid, *reqError) {
	maxTo := int64(maxTimeMs)
	if dataLang(rule) == "logql" {
		maxTo = maxLogTimeMs
	}
	if e := firstError(rangeIf(body.from < 0, "/from", "from must be at least 0"),
		rangeIf(body.to < body.from, "/to", "to must not be before from"), rangeIf(body.to > maxTo, "/to", "to is out of range"),
		rangeIf(body.from-body.pastMs < 0, "/pastMs", "from - pastMs must be at least 0")); e != nil {
		return pulsusdb.Grid{}, e
	}
	g, err := pulsusdb.OffsetGrid(body.from, body.to, interval.Milliseconds(), offset.Milliseconds())
	switch {
	case errors.Is(err, pulsusdb.ErrNoTick):
		return pulsusdb.Grid{}, nil
	case err != nil:
		return pulsusdb.Grid{}, fieldError("/draft/interval", "field.range", "the interval has no grid")
	case (g.End-g.Start)/g.Step+1 > maxBacktestPoints:
		return pulsusdb.Grid{}, fieldError("/to", "rule.backtest.chunkTooLong", "the chunk holds more than 10000 ticks")
	}
	return g, nil
}

// answerChunk is step 8: the range encoder (DSF when Accept lists it) over the first
// maxBacktestSeries series. The requested start it sends is the grid's own: the body's from may lie
// before the first tick (OffsetGrid), which DSF refuses, and a backtest asks for nothing before it.
func (b *backtestRoutes) answerChunk(w http.ResponseWriter, r *http.Request, rc *core.RequestCtx, h streamHead, src frameSource,
	grid pulsusdb.Grid, pointer string) {
	capped := &capSource{src: src, max: maxBacktestSeries}
	first, err := nextSeries(capped)
	if err != nil && !errors.Is(err, io.EOF) {
		writeReqError(w, b.runFailure(r.Context(), err, pointer))
		return
	}
	if wantsArrow(r) {
		b.q.streamArrow(w, r, rc, h, promplan.Planned{}, capped, grid, grid.Start, first)
		return
	}
	b.q.stream(w, r, rc, h, capped, grid, first, "alert_backtest_stream_aborted")
}

// capSource ends a stream after max series: reading series max+1 ends it, truncated with the
// warning backtest.series_cap.
type capSource struct {
	src    frameSource
	max, n int
	capped bool
}

// Next is the next series of the first max.
func (c *capSource) Next() (*pulsusdb.Series, error) {
	if c.capped {
		return nil, io.EOF
	}
	s, err := c.src.Next()
	if err != nil {
		return nil, err
	}
	if c.n == c.max {
		c.capped = true
		return nil, io.EOF
	}
	c.n++
	return s, nil
}

// Completeness is the source's, truncated with backtest.series_cap once capped.
func (c *capSource) Completeness() pulsusdb.Completeness {
	out := c.src.Completeness()
	if c.capped {
		out.Truncated = true
		out.Warnings = append(slices.Clone(out.Warnings), seriesCapWarning)
	}
	return out
}

// contextKeys are the context body's members (§3.3).
var contextKeys = []bodyKey{
	{"ownerTeam", true, stringMember(maxOwnerTeam)}, {"title", true, stringMember(maxBacktestTitle)},
	{"severity", true, func(p string, v json.RawMessage) *reqError {
		var s string
		if json.Unmarshal(v, &s) != nil || !slices.Contains([]string{"SEV1", "SEV2", "SEV3", "SEV4"}, s) {
			return fieldError(p, "field.range", "severity must be SEV1, SEV2, SEV3 or SEV4")
		}
		return nil
	}},
	{"labels", false, func(p string, v json.RawMessage) *reqError {
		var m map[string]string
		if json.Unmarshal(v, &m) != nil || m == nil {
			return fieldError(p, "field.type", "must be an object of strings")
		}
		return rangeIf(len(m) > maxContextLabels, p, "at most 64 labels")
	}},
	{"series", true, func(p string, v json.RawMessage) *reqError {
		var ss []json.RawMessage
		if json.Unmarshal(v, &ss) != nil || ss == nil {
			return fieldError(p, "field.type", "must be an array")
		}
		if len(ss) < 1 || len(ss) > maxContextSeries {
			return fieldError(p, "field.range", "1 to 501 series")
		}
		for i, s := range ss {
			var one seriesLabelsJSON
			dec := json.NewDecoder(bytes.NewReader(s))
			dec.DisallowUnknownFields()
			if dec.Decode(&one) != nil || one.Labels == nil {
				return fieldError(p+"/"+strconv.Itoa(i), "field.type", "must be {labels: an object of strings}")
			}
		}
		return nil
	}},
	{"from", true, integerMember}, {"to", true, integerMember},
}

// The context's JSON (AlertBacktestContextRequest, AlertBacktestContext).
type (
	seriesLabelsJSON struct {
		Labels map[string]string `json:"labels"`
	}
	backtestGroupJSON struct {
		Key        string `json:"key"`
		WaitMs     int64  `json:"waitMs"`
		IntervalMs int64  `json:"intervalMs"`
		RepeatMs   int64  `json:"repeatMs"`
	}
	backtestIncidentJSON struct {
		ID       string   `json:"id"`
		StartMs  int64    `json:"startMs"`
		EndMs    *int64   `json:"endMs"`
		Entities []string `json:"entities"`
	}
	backtestHistoryJSON struct {
		Available bool                   `json:"available"`
		Truncated bool                   `json:"truncated"`
		Incidents []backtestIncidentJSON `json:"incidents"`
	}
	backtestContextJSON struct {
		Groups        []backtestGroupJSON `json:"groups"`
		SeriesGroups  [][]int             `json:"seriesGroups"`
		PolicyVersion int64               `json:"policyVersion"`
		History       backtestHistoryJSON `json:"history"`
	}
)

// alertLabels are a series' labels as the evaluator stores them (the rule's labels win) and as the
// dispatcher routes them: severity unless set, alertname the title, alertstate and pulsus_state
// firing.
func alertLabels(series, rule map[string]string, title, severity string) map[string]string {
	out := make(map[string]string, len(series)+len(rule)+4)
	maps.Copy(out, series)
	maps.Copy(out, rule)
	if _, ok := out["severity"]; !ok {
		out["severity"] = severity
	}
	out["alertname"] = title
	out["alertstate"] = "firing"
	out["pulsus_state"] = "firing"
	return out
}

// serveContext is POST …/backtest/context (§3.3): the body, write on the owner team, each series'
// routing groups, then the incident history of their entities.
func (b *backtestRoutes) serveContext(w http.ResponseWriter, r *http.Request) {
	d := b.q.d
	m, e := readMembers(w, r, maxBacktestContextBody, contextKeys)
	if e != nil {
		writeReqError(w, e)
		return
	}
	var (
		ownerTeam, title, severity string
		labels                     map[string]string
		series                     []seriesLabelsJSON
	)
	_ = json.Unmarshal(m["ownerTeam"], &ownerTeam)
	_ = json.Unmarshal(m["title"], &title)
	_ = json.Unmarshal(m["severity"], &severity)
	if v, ok := m["labels"]; ok {
		_ = json.Unmarshal(v, &labels)
	}
	_ = json.Unmarshal(m["series"], &series)
	from, _ := integerOf("/from", m["from"])
	to, _ := integerOf("/to", m["to"])
	if e := firstError(rangeIf(from < 0, "/from", "from must be at least 0"), rangeIf(to < from, "/to", "to must not be before from")); e != nil {
		writeReqError(w, e)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), previewTimeout)
	defer cancel()
	if e := b.writable(ctx, ownerTeam); e != nil {
		writeReqError(w, e)
		return
	}
	if d.Policies == nil || d.Org.IsZero() {
		writeReqError(w, errBacktestUnavailable)
		return
	}
	sets := make([]map[string]string, 0, len(series))
	entities := []string{}
	for _, s := range series {
		l := alertLabels(s.Labels, labels, title, severity)
		sets = append(sets, l)
		if id, ok := l["entity_id"]; ok && !slices.Contains(entities, id) {
			entities = append(entities, id)
		}
	}
	slices.Sort(entities)
	rc := ruleRC(ctx)
	routed, err := d.Policies.RouteSets(ctx, rc, sets)
	if err != nil {
		b.contextFailure(ctx, w, "route_sets", err)
		return
	}
	out := backtestContextJSON{Groups: make([]backtestGroupJSON, 0, len(routed.Groups)), SeriesGroups: routed.Of,
		PolicyVersion: routed.Version}
	for _, g := range routed.Groups {
		out.Groups = append(out.Groups, backtestGroupJSON{Key: g.Key, WaitMs: g.Timing.GroupWait.Milliseconds(),
			IntervalMs: g.Timing.GroupInterval.Milliseconds(), RepeatMs: g.Timing.RepeatInterval.Milliseconds()})
	}
	// No entity: no incident can match, so nothing is read.
	out.History = historyJSON(core.IncidentHistory{Available: true})
	if len(entities) > 0 {
		h, err := b.incidents.History(ctx, rc, core.IncidentQuery{Entities: entities, FromMs: from - incidentLeadMs, ToMs: to,
			Limit: incidentLimit})
		if err != nil {
			b.contextFailure(ctx, w, "incidents", err)
			return
		}
		out.History = historyJSON(h)
	}
	d.Logger.DebugContext(ctx, "alert_backtest_context", "series", len(sets), "groups", len(out.Groups), "entities", len(entities),
		"history", out.History.Available, "request_id", rc.RequestID)
	writeJSON(w, http.StatusOK, out)
}

// MarshalJSON writes {"available":false} for an unavailable history, else every member.
func (h backtestHistoryJSON) MarshalJSON() ([]byte, error) {
	if !h.Available {
		return []byte(`{"available":false}`), nil
	}
	type full backtestHistoryJSON
	return json.Marshal(full(h))
}

// historyJSON is an incident source's answer as the context sends it.
func historyJSON(h core.IncidentHistory) backtestHistoryJSON {
	if !h.Available {
		return backtestHistoryJSON{}
	}
	out := backtestHistoryJSON{Available: true, Truncated: h.Truncated, Incidents: make([]backtestIncidentJSON, 0, len(h.Items))}
	for _, i := range h.Items {
		ents := i.Entities
		if ents == nil {
			ents = []string{}
		}
		out.Incidents = append(out.Incidents, backtestIncidentJSON{ID: i.ID, StartMs: i.StartMs, EndMs: i.EndMs, Entities: ents})
	}
	return out
}

// contextFailure answers a failed policy or incident read: nothing for a browser that went away,
// else 503 (logged).
func (b *backtestRoutes) contextFailure(ctx context.Context, w http.ResponseWriter, what string, err error) {
	if errors.Is(err, context.Canceled) && ctx.Err() != nil {
		return
	}
	b.q.d.Logger.WarnContext(ctx, "alert_backtest_context", "read", what, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
	writeReqError(w, errBacktestUnavailable)
}
