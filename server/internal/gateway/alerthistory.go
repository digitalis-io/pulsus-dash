package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// The alert state and history routes (#576 part A, T16 §5.1): hand-written GETs over
// Deps.AlertHistory, described in api/openapi.yaml and excluded from the generated server;
// x-permission alert.rule.read (the local principal holds it, D12). Times are ms since the epoch.
// Every 200 carries a weak ETag over the whole response (the cursor replaced by its logical
// position); If-None-Match answers 304.
const (
	instancesRoute     = "/api/dash/v1/alerting/instances"
	msgHistoryNotFound = "not found"
	attemptsRoute      = "/api/dash/v1/alerting/jobs/{job}/attempts"
	stateAtRoute       = "/api/dash/v1/alerting/state-at"
	maxRuleParams      = 50
	maxLabelMatchers   = 20
	maxMatcherLen      = 1024
	maxHistoryWindow   = 400 * 24 * time.Hour
	historyFutureSlack = time.Minute
)

var (
	historyLimitPattern = regexp.MustCompile(`^[0-9]{1,4}$`)
	instanceIDPattern   = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

// The page sizes of the routes (§3.2).
var (
	instanceLimits     = historyLimits{def: 100, max: 500}
	transitionLimits   = historyLimits{def: 200, max: 1000}
	notificationLimits = historyLimits{def: 50, max: 200}
	attemptLimits      = historyLimits{def: 50, max: 100}
)

// historyLimits are a route's default and maximum page size.
type historyLimits struct{ def, max int }

// historyRoutes serves the state and history routes.
type historyRoutes struct{ d Deps }

func (a *historyRoutes) mount(r chi.Router) {
	r.Get(instancesRoute, a.instances)
	r.Get(eventsRoute, a.events)
	r.Get(eventRoute, a.event)
	r.Get(rulesRoute+"/{uid}/instances/{instance}", a.instance)
	r.Get(rulesRoute+"/{uid}/history", a.history)
	r.Get(rulesRoute+"/{uid}/notifications", a.notifications)
	r.Get(attemptsRoute, a.attempts)
	r.Get(stateAtRoute, a.stateAt)
}

func (a *historyRoutes) now() time.Time {
	if a.d.Now != nil {
		return a.d.Now()
	}
	return time.Now()
}

// available writes 503 and returns false without a service or an organisation.
func (a *historyRoutes) available(w http.ResponseWriter) bool {
	if a.d.AlertHistory != nil && !a.d.Org.IsZero() {
		return true
	}
	WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
	return false
}

func queryFail(param string) *reqError {
	return fieldError("/"+param, "alerts.query."+param+".invalid", msgInvalidRequest)
}

// historyLimitParam is limit within l: absent → l.def.
func historyLimitParam(q url.Values, l historyLimits) (int, bool) {
	s, has, ok := single(q, "limit")
	if !has {
		return l.def, true
	}
	n, err := strconv.Atoi(s)
	if !ok || !historyLimitPattern.MatchString(s) || err != nil || n < 1 || n > l.max {
		return 0, false
	}
	return n, true
}

// cursorParam is the cursor ("" when absent); one over history.MaxCursorLen is invalid.
func cursorParam(q url.Values) (string, *reqError) {
	s, has, ok := single(q, "cursor")
	if !has {
		return "", nil
	}
	if !ok || s == "" || len(s) > history.MaxCursorLen {
		return "", fieldError("/cursor", "history.cursor.invalid", msgInvalidRequest)
	}
	return s, nil
}

// statesParam is a comma-separated list of names out of allowed, without empty items.
func statesParam(s string, allowed []string) ([]string, bool) {
	var out []string
	for _, x := range strings.Split(s, ",") {
		if !slices.Contains(allowed, x) {
			return nil, false
		}
		if !slices.Contains(out, x) {
			out = append(out, x)
		}
	}
	return out, true
}

// matcherParam parses name=value or name!=value.
func matcherParam(s string) (core.LabelMatcher, bool) {
	i := strings.IndexByte(s, '=')
	if i < 1 || len(s) > maxMatcherLen {
		return core.LabelMatcher{}, false
	}
	m := core.LabelMatcher{Name: s[:i], Value: s[i+1:]}
	if strings.HasSuffix(m.Name, "!") {
		m.Name, m.Negate = strings.TrimSuffix(m.Name, "!"), true
	}
	return m, m.Name != ""
}

// parseInstanceQuery validates rule, state, labels, limit and cursor in that order (§3.2).
func parseInstanceQuery(q url.Values) (core.InstanceQuery, *reqError) {
	var out core.InstanceQuery
	if vs, has := q["rule"]; has {
		if len(vs) > maxRuleParams {
			return core.InstanceQuery{}, queryFail("rule")
		}
		for _, v := range vs {
			if !uidPattern.MatchString(v) {
				return core.InstanceQuery{}, queryFail("rule")
			}
		}
		out.Rules = slices.Clone(vs)
	}
	if s, has, ok := single(q, "state"); has {
		st, valid := statesParam(s, core.InstanceStates)
		if !ok || !valid {
			return core.InstanceQuery{}, queryFail("state")
		}
		out.States = st
	}
	if vs, has := q["labels"]; has {
		if len(vs) > maxLabelMatchers {
			return core.InstanceQuery{}, queryFail("labels")
		}
		for _, v := range vs {
			m, ok := matcherParam(v)
			if !ok {
				return core.InstanceQuery{}, queryFail("labels")
			}
			out.Labels = append(out.Labels, m)
		}
	}
	n, ok := historyLimitParam(q, instanceLimits)
	if !ok {
		return core.InstanceQuery{}, queryFail("limit")
	}
	out.Limit = n
	c, e := cursorParam(q)
	if e != nil {
		return core.InstanceQuery{}, e
	}
	out.Cursor = c
	return out, nil
}

// timeParam is an optional window bound in ms.
func timeParam(q url.Values, name string) (*time.Time, bool) {
	s, has, ok := single(q, name)
	if !has {
		return nil, true
	}
	n, valid := epochParam(s)
	if !ok || !valid {
		return nil, false
	}
	t := time.UnixMilli(n).UTC()
	return &t, true
}

// parseHistoryQuery validates from, to, instance, kind (withKind), limit and cursor, then the
// window (§3.2): on a first page the defaults are resolved here (to = now, from = to − 24 h) and
// the window checked (from < to, to ≤ now + 1 min, at most 400 days); a continuation takes the
// cursor's window, and a from or to given with it must equal the cursor's.
func parseHistoryQuery(q url.Values, now time.Time, l historyLimits, withKind bool) (core.HistoryQuery, *reqError) {
	var out core.HistoryQuery
	var ok bool
	if out.From, ok = timeParam(q, "from"); !ok {
		return core.HistoryQuery{}, queryFail("from")
	}
	if out.To, ok = timeParam(q, "to"); !ok {
		return core.HistoryQuery{}, queryFail("to")
	}
	if s, has, single := single(q, "instance"); has {
		if !single || !instanceIDPattern.MatchString(s) {
			return core.HistoryQuery{}, queryFail("instance")
		}
		out.Instance = s
	}
	out.Kind = core.HistoryAll
	if s, has, single := single(q, "kind"); has && withKind {
		k := core.HistoryKind(s)
		if !single || (k != core.HistoryAll && k != core.HistoryState && k != core.HistoryFlag) {
			return core.HistoryQuery{}, queryFail("kind")
		}
		out.Kind = k
	}
	if out.Limit, ok = historyLimitParam(q, l); !ok {
		return core.HistoryQuery{}, queryFail("limit")
	}
	c, e := cursorParam(q)
	if e != nil {
		return core.HistoryQuery{}, e
	}
	out.Cursor = c
	if c == "" {
		to := now.UTC()
		if out.To != nil {
			to = *out.To
		}
		from := to.Add(-24 * time.Hour)
		if out.From != nil {
			from = *out.From
		}
		out.From, out.To = &from, &to
	}
	if out.From != nil && out.To != nil {
		switch {
		case !out.From.Before(*out.To):
			return core.HistoryQuery{}, fieldError("/from", "history.window.invalid", msgInvalidRequest)
		case out.To.After(now.Add(historyFutureSlack)):
			return core.HistoryQuery{}, fieldError("/to", "history.window.invalid", msgInvalidRequest)
		case out.To.Sub(*out.From) > maxHistoryWindow:
			return core.HistoryQuery{}, fieldError("/from", "history.window.tooLong", msgInvalidRequest)
		}
	}
	return out, nil
}

// parseAttemptsQuery validates limit and cursor.
func parseAttemptsQuery(q url.Values) (string, int, *reqError) {
	n, ok := historyLimitParam(q, attemptLimits)
	if !ok {
		return "", 0, queryFail("limit")
	}
	c, e := cursorParam(q)
	if e != nil {
		return "", 0, e
	}
	return c, n, nil
}

// The JSON images of the pages' envelope fields; the items come encoded from the service.
type (
	alertRuleRefJSON struct {
		UID     string `json:"uid"`
		Title   string `json:"title"`
		Paused  bool   `json:"paused"`
		Deleted bool   `json:"deleted"`
	}
	toldBeforeJSON struct {
		At       int64  `json:"at"`
		StartsAt int64  `json:"startsAt"`
		Cause    string `json:"cause"`
		Event    int64  `json:"event"`
	}
	historySummaryJSON struct {
		Fired          int64   `json:"fired"`
		Flaps          int64   `json:"flaps"`
		LastEvalAt     *int64  `json:"lastEvalAt,omitempty"`
		LastEvalStatus *string `json:"lastEvalStatus,omitempty"`
		Acked          int64   `json:"acked"`
		MttaMs         *int64  `json:"mttaMs,omitempty"`
	}
)

func msPtr(t *time.Time) *int64 {
	if t == nil {
		return nil
	}
	v := t.UnixMilli()
	return &v
}

func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func toRuleRefJSON(r core.RuleRef) alertRuleRefJSON {
	return alertRuleRefJSON{UID: r.UID, Title: r.Title, Paused: r.Paused, Deleted: r.Deleted}
}

// field is one envelope member after the items: its name and value.
type field struct {
	name  string
	value any
}

// fail answers a service error: 400 history.cursor.invalid, 403 scope_denied (scope.restricted),
// 404, 503 with the HistoryUnavailable reason (logged), nothing for a cancelled request.
func (a *historyRoutes) fail(ctx context.Context, w http.ResponseWriter, op string, err error) {
	var hu *core.HistoryUnavailable
	var oor *core.EventOutOfRetention
	switch {
	case errors.As(err, &oor):
		WriteErrorBody(w, http.StatusNotFound, api.ErrorBody{Code: api.NotFound, Message: msgHistoryNotFound,
			Hint: hint("reason", "history.event.outOfRetention", "oldest", oor.Oldest.UnixMilli())})
	case errors.Is(err, core.ErrCursorInvalid):
		writeReqError(w, fieldError("/cursor", "history.cursor.invalid", msgInvalidRequest))
	case errors.Is(err, core.ErrScopeDenied):
		WriteErrorBody(w, http.StatusForbidden, api.ErrorBody{Code: api.ScopeDenied, Message: msgScopeDenied, Hint: hint("reason", "scope.restricted")})
	case errors.Is(err, core.ErrNotFound):
		WriteError(w, http.StatusNotFound, api.NotFound, msgHistoryNotFound)
	case errors.Is(err, context.Canceled) && ctx.Err() != nil:
		// The client went away: nothing is written (the access log records 499).
	case errors.As(err, &hu):
		a.d.Logger.WarnContext(ctx, "alert history unavailable", "op", op, "reason", hu.Reason, "error", hu.Error(),
			"request_id", rcFrom(ctx).RequestID)
		WriteErrorBody(w, http.StatusServiceUnavailable, api.ErrorBody{Code: api.Unavailable, Message: msgUnavailable, Hint: hint("reason", hu.Reason)})
	default:
		a.d.Logger.ErrorContext(ctx, "alert history", "op", op, "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		WriteErrorBody(w, http.StatusServiceUnavailable, api.ErrorBody{Code: api.Unavailable, Message: msgUnavailable,
			Hint: hint("reason", core.ReasonStoreUnavailable)})
	}
}

// writePage answers a page (§4.5, review r2 R2-2): {"items":[…], fields…, "nextCursor"}. The
// items are the service's encoded bytes, each written once: the ETag is hashed over the same bytes
// with nextCursor replaced by the page's logical position, then a 304 or the body is written from
// them. No page is marshalled whole.
func (a *historyRoutes) writePage(ctx context.Context, w http.ResponseWriter, r *http.Request, items []json.RawMessage, page core.Page,
	fields ...field) {
	head := []byte(`{"items":[`)
	var tail []byte
	tail = append(tail, ']')
	for _, f := range fields {
		b, err := json.Marshal(f.value)
		if err != nil {
			a.encodeFailed(ctx, w, err)
			return
		}
		tail = append(append(tail, `,"`+f.name+`":`...), b...)
	}
	cursorField := func(v string) []byte {
		b, _ := json.Marshal(v) // a string always encodes
		return append([]byte(`,"nextCursor":`), b...)
	}
	t := history.NewTagger()
	t.Write(head)
	for i, it := range items {
		if i > 0 {
			t.Write([]byte{','})
		}
		t.Write(it)
	}
	t.Write(tail)
	t.Write(cursorField(page.CursorTag))
	t.Write([]byte{'}'})
	tag := t.Tag()
	w.Header().Set("ETag", tag)
	if inm := r.Header.Get("If-None-Match"); inm != "" && history.Matches(inm, tag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(head)
	for i, it := range items {
		if i > 0 {
			_, _ = w.Write([]byte{','})
		}
		_, _ = w.Write(it)
	}
	_, _ = w.Write(tail)
	if page.NextCursor != "" {
		_, _ = w.Write(cursorField(page.NextCursor))
	}
	_, _ = w.Write([]byte("}\n"))
}

// writeOne answers one encoded item with its weak ETag over the same bytes, or 304.
func (a *historyRoutes) writeOne(w http.ResponseWriter, r *http.Request, item []byte) {
	t := history.NewTagger()
	t.Write(item)
	tag := t.Tag()
	w.Header().Set("ETag", tag)
	if inm := r.Header.Get("If-None-Match"); inm != "" && history.Matches(inm, tag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(item) // #nosec G705 -- JSON the service encoded, served as application/json
	_, _ = w.Write([]byte("\n"))
}

func (a *historyRoutes) encodeFailed(ctx context.Context, w http.ResponseWriter, err error) {
	a.d.Logger.ErrorContext(ctx, "alert history encode", "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
	WriteError(w, http.StatusInternalServerError, api.Internal, "internal error")
}

func (a *historyRoutes) instances(w http.ResponseWriter, r *http.Request) {
	q, e := parseInstanceQuery(r.URL.Query())
	if e != nil {
		writeReqError(w, e)
		return
	}
	if !a.available(w) {
		return
	}
	ctx := r.Context()
	set, err := readable(ctx, a.d)
	if err != nil {
		a.fail(ctx, w, "instances", err)
		return
	}
	q.Readable, q.ReadCheck = set, authz.ReadFilter(a.d.Authz)
	page, err := a.d.AlertHistory.Instances(ctx, ruleRC(ctx), q)
	if err != nil {
		a.fail(ctx, w, "instances", err)
		return
	}
	a.writePage(ctx, w, r, page.Items, page.Page)
}

func (a *historyRoutes) instance(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	uid, ok := ruleUID(w, r)
	if !ok {
		return
	}
	id := chi.URLParam(r, "instance")
	if !instanceIDPattern.MatchString(id) {
		WriteError(w, http.StatusNotFound, api.NotFound, msgHistoryNotFound)
		return
	}
	ctx := r.Context()
	inst, err := a.d.AlertHistory.Instance(ctx, ruleRC(ctx), uid, id)
	if err == nil {
		err = readAllowed(ctx, a.d, inst.Authz)
	}
	if err != nil {
		a.fail(ctx, w, "instance", err)
		return
	}
	b, err := history.EncodeInstance(inst)
	if err != nil {
		a.encodeFailed(ctx, w, err)
		return
	}
	a.writeOne(w, r, b)
}

func (a *historyRoutes) history(w http.ResponseWriter, r *http.Request) {
	q, e := parseHistoryQuery(r.URL.Query(), a.now(), transitionLimits, true)
	if e != nil {
		writeReqError(w, e)
		return
	}
	if !a.available(w) {
		return
	}
	uid, ok := ruleUID(w, r)
	if !ok {
		return
	}
	q.RuleUID = uid
	ctx := r.Context()
	page, err := a.d.AlertHistory.Transitions(ctx, ruleRC(ctx), q)
	if err == nil {
		err = readAllowed(ctx, a.d, page.Authz)
	}
	if err != nil {
		a.fail(ctx, w, "history", err)
		return
	}
	fields := []field{{"rule", toRuleRefJSON(page.Rule)}}
	if s := page.Summary; s != nil {
		fields = append(fields, field{"summary", historySummaryJSON{Fired: s.Fired, Flaps: s.Flaps, LastEvalAt: msPtr(s.LastEvalAt),
			LastEvalStatus: strPtr(s.LastEvalStatus), Acked: s.Acked, MttaMs: s.MttaMs}})
	}
	a.writePage(ctx, w, r, page.Items, page.Page, fields...)
}

func (a *historyRoutes) notifications(w http.ResponseWriter, r *http.Request) {
	q, e := parseHistoryQuery(r.URL.Query(), a.now(), notificationLimits, false)
	if e != nil {
		writeReqError(w, e)
		return
	}
	if !a.available(w) {
		return
	}
	uid, ok := ruleUID(w, r)
	if !ok {
		return
	}
	q.RuleUID = uid
	if q.Event, ok = timeParam(r.URL.Query(), "event"); !ok {
		writeReqError(w, queryFail("event"))
		return
	}
	if q.Event != nil {
		if q.Instance == "" {
			writeReqError(w, queryFail("instance"))
			return
		}
		q.ReadCheck = authz.ReadFilter(a.d.Authz)
	}
	ctx := r.Context()
	page, err := a.d.AlertHistory.Notifications(ctx, ruleRC(ctx), q)
	if err == nil {
		err = readAllowed(ctx, a.d, page.Authz)
	}
	if err != nil {
		a.fail(ctx, w, "notifications", err)
		return
	}
	fields := []field{{"rule", toRuleRefJSON(page.Rule)}}
	if page.Event != nil {
		fields = append(fields, field{"event", page.Event.UnixMilli()})
	}
	if b := page.ToldBefore; b != nil {
		fields = append(fields, field{"toldBefore", toldBeforeJSON{At: b.At.UnixMilli(), StartsAt: b.StartsAt.UnixMilli(), Cause: b.Cause, Event: b.Event.UnixMilli()}})
	}
	a.writePage(ctx, w, r, page.Items, page.Page, fields...)
}

func (a *historyRoutes) attempts(w http.ResponseWriter, r *http.Request) {
	c, limit, e := parseAttemptsQuery(r.URL.Query())
	if e != nil {
		writeReqError(w, e)
		return
	}
	if !a.available(w) {
		return
	}
	job, err := uuid.Parse(chi.URLParam(r, "job"))
	if err != nil {
		WriteError(w, http.StatusNotFound, api.NotFound, msgHistoryNotFound)
		return
	}
	ctx := r.Context()
	page, err := a.d.AlertHistory.Attempts(ctx, ruleRC(ctx), job, c, limit)
	if err != nil {
		a.fail(ctx, w, "attempts", err)
		return
	}
	a.writePage(ctx, w, r, page.Items, page.Page)
}

// The state at a past time (#666 §3.2): GET state-at?t=<ms>&rule=<uid>…, x-permission
// alert.rule.read. The rows are written as the service's pages are encoded (4 workers each); the
// first is encoded before any byte, so its failure is still an error answer, and a later failure
// aborts the connection.

// stateAtWorkers are the goroutines that encode one page.
const stateAtWorkers = 4

// The messages of the state-at refusals.
const (
	msgStateAtRange      = "the time is older than the retained alert history allows"
	msgStateAtIncomplete = "the stored history cannot show the state at that time"
	msgStateAtTooBroad   = "the rules have too many history rows around that time; name fewer rules"
)

// parseStateAtQuery validates t (required, once, epoch ms, at most now + 1 min) and rule (at most
// 50, each a uid).
func parseStateAtQuery(q url.Values, now time.Time) (core.StateAtQuery, *reqError) {
	var out core.StateAtQuery
	s, has, ok := single(q, "t")
	n, valid := epochParam(s)
	if !has || !ok || !valid {
		return core.StateAtQuery{}, queryFail("t")
	}
	out.T = time.UnixMilli(n).UTC()
	if out.T.After(now.Add(historyFutureSlack)) {
		return core.StateAtQuery{}, queryFail("t")
	}
	if vs, has := q["rule"]; has {
		if len(vs) > maxRuleParams {
			return core.StateAtQuery{}, queryFail("rule")
		}
		for _, v := range vs {
			if !uidPattern.MatchString(v) {
				return core.StateAtQuery{}, queryFail("rule")
			}
		}
		out.Rules = slices.Clone(vs)
	}
	return out, nil
}

func (a *historyRoutes) stateAt(w http.ResponseWriter, r *http.Request) {
	q, e := parseStateAtQuery(r.URL.Query(), a.now())
	if e != nil {
		writeReqError(w, e)
		return
	}
	if !a.available(w) {
		return
	}
	ctx := r.Context()
	q.ReadCheck = authz.ReadFilter(a.d.Authz)
	res, err := a.d.AlertHistory.StateAt(ctx, ruleRC(ctx), q)
	var rng *core.StateAtRange
	var inc *core.StateAtIncomplete
	switch {
	case errors.As(err, &rng):
		WriteErrorBody(w, http.StatusUnprocessableEntity, api.ErrorBody{Code: api.Invalid, Message: msgStateAtRange,
			Fields: &[]api.FieldError{{Pointer: "/t", MessageKey: "alerts.stateAt.outOfRetention"}}, Hint: hint("oldest", rng.Oldest.UnixMilli())})
		return
	case errors.As(err, &inc):
		WriteErrorBody(w, http.StatusUnprocessableEntity, api.ErrorBody{Code: api.Invalid, Message: msgStateAtIncomplete,
			Fields: &[]api.FieldError{{Pointer: "/t", MessageKey: "alerts.stateAt.incomplete"}}, Hint: hint("reason", inc.Reason)})
		return
	case errors.Is(err, core.ErrStateAtTooBroad):
		WriteErrorBody(w, http.StatusUnprocessableEntity, api.ErrorBody{Code: api.TooBroad, Message: msgStateAtTooBroad,
			Fields: &[]api.FieldError{{Pointer: "/rule", MessageKey: "alerts.stateAt.tooBroad"}}})
		return
	case err != nil:
		a.fail(ctx, w, "state-at", err)
		return
	}
	var first []json.RawMessage
	if len(res.Pages) > 0 {
		if first, err = res.Pages[0].Encode(ctx, stateAtWorkers); err != nil {
			a.fail(ctx, w, "state-at", err)
			return
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`{"t":` + strconv.FormatInt(q.T.UnixMilli(), 10) + `,"rows":[`))
	n := 0
	write := func(rows []json.RawMessage) {
		for _, row := range rows {
			if n > 0 {
				_, _ = w.Write([]byte{','})
			}
			_, _ = w.Write(row)
			n++
		}
	}
	write(first)
	for _, p := range res.Pages[min(1, len(res.Pages)):] {
		rows, err := p.Encode(ctx, stateAtWorkers)
		if err != nil {
			// The status is written: the connection is aborted so that no client reads a partial
			// answer as whole.
			a.d.Logger.ErrorContext(ctx, "alert state-at encode", "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
			panic(http.ErrAbortHandler)
		}
		write(rows)
	}
	_, _ = w.Write([]byte("]}\n"))
}
