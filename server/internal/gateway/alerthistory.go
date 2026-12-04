package gateway

import (
	"context"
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

// historyRoutes serves the five state and history routes.
type historyRoutes struct{ d Deps }

func (a *historyRoutes) mount(r chi.Router) {
	r.Get(instancesRoute, a.instances)
	r.Get(rulesRoute+"/{uid}/instances/{instance}", a.instance)
	r.Get(rulesRoute+"/{uid}/history", a.history)
	r.Get(rulesRoute+"/{uid}/notifications", a.notifications)
	r.Get(attemptsRoute, a.attempts)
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

// The JSON images of the §3.2 schemas.
type (
	alertInstanceJSON struct {
		Rule             string                 `json:"rule"`
		Instance         string                 `json:"instance"`
		IsPlaceholder    bool                   `json:"isPlaceholder"`
		State            string                 `json:"state"`
		Since            int64                  `json:"since"`
		ActiveAt         *int64                 `json:"activeAt,omitempty"`
		FiredAt          *int64                 `json:"firedAt,omitempty"`
		ResolvedAt       *int64                 `json:"resolvedAt,omitempty"`
		LastEvalAt       *int64                 `json:"lastEvalAt,omitempty"`
		Value            *string                `json:"value,omitempty"`
		Flags            []string               `json:"flags"`
		DataStatus       string                 `json:"dataStatus"`
		Severity         string                 `json:"severity"`
		EntityID         *uuid.UUID             `json:"entityId,omitempty"`
		AckedBy          *uuid.UUID             `json:"ackedBy,omitempty"`
		AckedAt          *int64                 `json:"ackedAt,omitempty"`
		Labels           map[string]string      `json:"labels"`
		Annotations      map[string]string      `json:"annotations"`
		LastNotification *alertNotificationJSON `json:"lastNotification,omitempty"`
	}
	alertInstancePageJSON struct {
		Items      []alertInstanceJSON `json:"items"`
		NextCursor *string             `json:"nextCursor,omitempty"`
	}
	alertRuleRefJSON struct {
		UID     string `json:"uid"`
		Title   string `json:"title"`
		Paused  bool   `json:"paused"`
		Deleted bool   `json:"deleted"`
	}
	transitionActorJSON struct {
		Kind string    `json:"kind"`
		ID   uuid.UUID `json:"id"`
	}
	alertTransitionJSON struct {
		At          int64                `json:"at"`
		Kind        string               `json:"kind"`
		From        *string              `json:"from,omitempty"`
		To          string               `json:"to"`
		FlagsBefore []string             `json:"flagsBefore"`
		FlagsAfter  []string             `json:"flagsAfter"`
		Instance    string               `json:"instance"`
		RuleVersion int64                `json:"ruleVersion"`
		Severity    string               `json:"severity"`
		DataStatus  string               `json:"dataStatus"`
		Value       *string              `json:"value,omitempty"`
		Threshold   *string              `json:"threshold,omitempty"`
		EntityID    *uuid.UUID           `json:"entityId,omitempty"`
		Actor       *transitionActorJSON `json:"actor,omitempty"`
		Labels      map[string]string    `json:"labels"`
	}
	historySummaryJSON struct {
		Fired          int64   `json:"fired"`
		Flaps          int64   `json:"flaps"`
		LastEvalAt     *int64  `json:"lastEvalAt,omitempty"`
		LastEvalStatus *string `json:"lastEvalStatus,omitempty"`
	}
	alertHistoryPageJSON struct {
		Rule       alertRuleRefJSON      `json:"rule"`
		Items      []alertTransitionJSON `json:"items"`
		Summary    *historySummaryJSON   `json:"summary,omitempty"`
		NextCursor *string               `json:"nextCursor,omitempty"`
	}
	contactPointRefJSON struct {
		UID     string `json:"uid"`
		Name    string `json:"name"`
		Deleted bool   `json:"deleted"`
	}
	integrationRefJSON struct {
		UID  string `json:"uid"`
		Kind string `json:"kind"`
	}
	alertNotificationJSON struct {
		Job          uuid.UUID           `json:"job"`
		At           int64               `json:"at"`
		Instance     string              `json:"instance"`
		SentAs       string              `json:"sentAs"`
		AlertState   string              `json:"alertState"`
		Reason       string              `json:"reason"`
		ContactPoint contactPointRefJSON `json:"contactPoint"`
		Integration  integrationRefJSON  `json:"integration"`
		RouteID      string              `json:"routeId"`
		Outcome      string              `json:"outcome"`
		Attempts     int64               `json:"attempts"`
		FinishedAt   *int64              `json:"finishedAt,omitempty"`
		Truncated    int64               `json:"truncated"`
	}
	alertNotificationPageJSON struct {
		Rule       alertRuleRefJSON        `json:"rule"`
		Items      []alertNotificationJSON `json:"items"`
		NextCursor *string                 `json:"nextCursor,omitempty"`
	}
	attemptJSON struct {
		Attempt      int64   `json:"attempt"`
		At           int64   `json:"at"`
		Status       string  `json:"status"`
		ResponseCode *int64  `json:"responseCode,omitempty"`
		LatencyMs    *int64  `json:"latencyMs,omitempty"`
		ErrorClass   *string `json:"errorClass,omitempty"`
		Reason       *string `json:"reason,omitempty"`
	}
	attemptPageJSON struct {
		Items      []attemptJSON `json:"items"`
		NextCursor *string       `json:"nextCursor,omitempty"`
	}
)

func msPtr(t *time.Time) *int64 {
	if t == nil {
		return nil
	}
	v := t.UnixMilli()
	return &v
}

// numText is a sample as its shortest decimal text ("0.125"); nil stays absent.
func numText(v *float64) *string {
	if v == nil {
		return nil
	}
	s := strconv.FormatFloat(*v, 'g', -1, 64)
	return &s
}

func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func toNotificationJSON(n core.AlertNotification) alertNotificationJSON {
	return alertNotificationJSON{Job: n.Job, At: n.At.UnixMilli(), Instance: n.Instance, SentAs: n.SentAs, AlertState: n.AlertState,
		Reason: n.Reason, ContactPoint: contactPointRefJSON{UID: n.ContactPoint.UID, Name: n.ContactPoint.Name, Deleted: n.ContactPoint.Deleted},
		Integration: integrationRefJSON{UID: n.IntegrationUID, Kind: n.IntegrationKind}, RouteID: n.RouteID, Outcome: n.Outcome,
		Attempts: n.Attempts, FinishedAt: msPtr(n.FinishedAt), Truncated: n.Truncated}
}

func toInstanceJSON(i core.AlertInstance) alertInstanceJSON {
	out := alertInstanceJSON{Rule: i.Rule, Instance: i.Instance, IsPlaceholder: i.IsPlaceholder, State: i.State, Since: i.Since.UnixMilli(),
		ActiveAt: msPtr(i.ActiveAt), FiredAt: msPtr(i.FiredAt), ResolvedAt: msPtr(i.ResolvedAt), LastEvalAt: msPtr(i.LastEvalAt),
		Value: numText(i.Value), Flags: i.Flags, DataStatus: i.DataStatus, Severity: i.Severity, EntityID: i.EntityID, AckedBy: i.AckedBy,
		AckedAt: msPtr(i.AckedAt), Labels: i.Labels, Annotations: i.Annotations}
	if i.LastNotification != nil {
		n := toNotificationJSON(*i.LastNotification)
		out.LastNotification = &n
	}
	return out
}

func toRuleRefJSON(r core.RuleRef) alertRuleRefJSON {
	return alertRuleRefJSON{UID: r.UID, Title: r.Title, Paused: r.Paused, Deleted: r.Deleted}
}

func cursorOf(p core.Page) *string { return strPtr(p.NextCursor) }

// fail answers a service error: 400 history.cursor.invalid, 403 scope_denied (scope.restricted),
// 404, 503 with the HistoryUnavailable reason (logged), nothing for a cancelled request.
func (a *historyRoutes) fail(ctx context.Context, w http.ResponseWriter, op string, err error) {
	var hu *core.HistoryUnavailable
	switch {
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

// respond writes body with its weak ETag, or 304 when If-None-Match matches. forTag is the body
// with its cursor replaced by the page's logical position (§4.5).
func (a *historyRoutes) respond(ctx context.Context, w http.ResponseWriter, r *http.Request, body, forTag any) {
	tag, err := history.ETag(forTag)
	if err != nil {
		a.d.Logger.ErrorContext(ctx, "alert history etag", "error", err.Error(), "request_id", rcFrom(ctx).RequestID)
		WriteError(w, http.StatusInternalServerError, api.Internal, "internal error")
		return
	}
	w.Header().Set("ETag", tag)
	if inm := r.Header.Get("If-None-Match"); inm != "" && history.Matches(inm, tag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	writeJSON(w, http.StatusOK, body)
}

func tagOf(p core.Page) *string { t := p.CursorTag; return &t }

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
	page, err := a.d.AlertHistory.Instances(ctx, ruleRC(ctx), q)
	if err != nil {
		a.fail(ctx, w, "instances", err)
		return
	}
	out := alertInstancePageJSON{Items: make([]alertInstanceJSON, 0, len(page.Items))}
	for _, i := range page.Items {
		out.Items = append(out.Items, toInstanceJSON(i))
	}
	tagged := out
	out.NextCursor, tagged.NextCursor = cursorOf(page.Page), tagOf(page.Page)
	a.respond(ctx, w, r, out, tagged)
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
	if err != nil {
		a.fail(ctx, w, "instance", err)
		return
	}
	out := toInstanceJSON(inst)
	a.respond(ctx, w, r, out, out)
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
	if err != nil {
		a.fail(ctx, w, "history", err)
		return
	}
	out := alertHistoryPageJSON{Rule: toRuleRefJSON(page.Rule), Items: make([]alertTransitionJSON, 0, len(page.Items))}
	for _, t := range page.Items {
		it := alertTransitionJSON{At: t.At.UnixMilli(), Kind: t.Kind, From: t.From, To: t.To, FlagsBefore: t.FlagsBefore,
			FlagsAfter: t.FlagsAfter, Instance: t.Instance, RuleVersion: t.RuleVersion, Severity: t.Severity, DataStatus: t.DataStatus,
			Value: numText(t.Value), Threshold: numText(t.Threshold), EntityID: t.EntityID, Labels: t.Labels}
		if t.Actor != nil {
			it.Actor = &transitionActorJSON{Kind: t.Actor.Kind, ID: t.Actor.ID}
		}
		out.Items = append(out.Items, it)
	}
	if s := page.Summary; s != nil {
		out.Summary = &historySummaryJSON{Fired: s.Fired, Flaps: s.Flaps, LastEvalAt: msPtr(s.LastEvalAt), LastEvalStatus: strPtr(s.LastEvalStatus)}
	}
	tagged := out
	out.NextCursor, tagged.NextCursor = cursorOf(page.Page), tagOf(page.Page)
	a.respond(ctx, w, r, out, tagged)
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
	ctx := r.Context()
	page, err := a.d.AlertHistory.Notifications(ctx, ruleRC(ctx), q)
	if err != nil {
		a.fail(ctx, w, "notifications", err)
		return
	}
	out := alertNotificationPageJSON{Rule: toRuleRefJSON(page.Rule), Items: make([]alertNotificationJSON, 0, len(page.Items))}
	for _, n := range page.Items {
		out.Items = append(out.Items, toNotificationJSON(n))
	}
	tagged := out
	out.NextCursor, tagged.NextCursor = cursorOf(page.Page), tagOf(page.Page)
	a.respond(ctx, w, r, out, tagged)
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
	out := attemptPageJSON{Items: make([]attemptJSON, 0, len(page.Items))}
	for _, at := range page.Items {
		out.Items = append(out.Items, attemptJSON{Attempt: at.Attempt, At: at.At.UnixMilli(), Status: at.Status, ResponseCode: at.ResponseCode,
			LatencyMs: at.LatencyMs, ErrorClass: strPtr(at.ErrorClass), Reason: strPtr(at.Reason)})
	}
	tagged := out
	out.NextCursor, tagged.NextCursor = cursorOf(page.Page), tagOf(page.Page)
	a.respond(ctx, w, r, out, tagged)
}
