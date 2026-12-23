package gateway

import (
	"context"
	"net/http"
	"net/url"
	"regexp"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The alert event list (#792 §3.3, T16-043): a hand-written GET over Deps.AlertHistory, described in
// api/openapi.yaml and excluded from the generated server; x-permission alert.rule.read.
const (
	eventsRoute  = "/api/dash/v1/alerting/events"
	eventRoute   = eventsRoute + "/{rule}/{instance}/{at}"
	maxEventText = 100
)

var (
	eventLimits        = historyLimits{def: 50, max: 200}
	fingerprintPattern = regexp.MustCompile(`^[0-9a-f]{16}$`)
)

// parseEventQuery validates from, to, state, severity, rule, labels, q, fp, limit and cursor in that
// order, then the window. An absent to is now, and stays absent: a cursor carries the time.
func parseEventQuery(q url.Values, now time.Time) (core.EventQuery, *reqError) {
	fail := func(param string) (core.EventQuery, *reqError) { return core.EventQuery{}, queryFail(param) }
	from, ok := timeParam(q, "from")
	if !ok || from == nil {
		return fail("from")
	}
	out := core.EventQuery{From: *from}
	if out.To, ok = timeParam(q, "to"); !ok {
		return fail("to")
	}
	if s, has, one := single(q, "state"); has {
		if out.States, ok = statesParam(s, core.EventStates); !one || !ok {
			return fail("state")
		}
	}
	if s, has, one := single(q, "severity"); has {
		if out.Severities, ok = statesParam(s, core.EventSeverities); !one || !ok {
			return fail("severity")
		}
	}
	// rule, labels, limit and cursor are the instance list's.
	rest := url.Values{}
	for _, k := range []string{"rule", "labels"} {
		if v, has := q[k]; has {
			rest[k] = v
		}
	}
	list, e := parseInstanceQuery(rest)
	if e != nil {
		return core.EventQuery{}, e
	}
	out.Rules, out.Labels = list.Rules, list.Labels
	if s, has, one := single(q, "q"); has {
		if !one || !utf8.ValidString(s) || utf8.RuneCountInString(s) > maxEventText {
			return fail("q")
		}
		out.Text = s
	}
	if s, has, one := single(q, "fp"); has {
		if !one || !fingerprintPattern.MatchString(s) || len(out.Rules) != 1 {
			return fail("fp")
		}
		out.Fingerprint = s
	}
	if out.Limit, ok = historyLimitParam(q, eventLimits); !ok {
		return fail("limit")
	}
	if out.Cursor, e = cursorParam(q); e != nil {
		return core.EventQuery{}, e
	}
	to := now
	if out.To != nil {
		to = *out.To
	}
	switch {
	case !out.From.Before(to):
		return core.EventQuery{}, fieldError("/from", "history.window.invalid", msgInvalidRequest)
	case to.After(now.Add(historyFutureSlack)):
		return core.EventQuery{}, fieldError("/to", "history.window.invalid", msgInvalidRequest)
	case to.Sub(out.From) > maxHistoryWindow:
		return core.EventQuery{}, fieldError("/from", "history.window.tooLong", msgInvalidRequest)
	}
	return out, nil
}

// eventGapJSON is one run of hours without an evaluation.
type eventGapJSON struct {
	From int64 `json:"from"`
	To   int64 `json:"to"`
}

// eventFields are the page's members beside its items: each only when there is something to say.
func eventFields(p core.EventPage) []field {
	var out []field
	at := func(name string, t *time.Time) {
		if t != nil {
			out = append(out, field{name, t.UnixMilli()})
		}
	}
	at("searchedTo", p.SearchedTo)
	if p.BeforeCapped {
		out = append(out, field{"beforeCapped", true})
	}
	h := p.Head
	if h == nil {
		return out
	}
	out = append(out, field{"firingNow", h.FiringNow})
	at("historyFrom", h.HistoryFrom)
	gaps := make([]eventGapJSON, len(h.Gaps))
	for i, g := range h.Gaps {
		gaps[i] = eventGapJSON{From: g.From.UnixMilli(), To: g.To.UnixMilli()}
	}
	out = append(out, field{"gaps", gaps})
	at("gapsKnownFrom", h.GapsKnownFrom)
	at("staleSince", h.StaleSince)
	if h.Overdue > 0 {
		out = append(out, field{"overdue", h.Overdue})
	}
	if h.NoRules {
		out = append(out, field{"noRules", true})
	}
	return out
}

func (a *historyRoutes) events(w http.ResponseWriter, r *http.Request) {
	q, e := parseEventQuery(r.URL.Query(), a.now())
	if e != nil {
		writeReqError(w, e)
		return
	}
	if !a.available(w) {
		return
	}
	ctx := r.Context()
	q.ReadCheck = authz.ReadFilter(a.d.Authz)
	page, err := a.d.AlertHistory.Events(ctx, ruleRC(ctx), q)
	if err != nil {
		a.fail(ctx, w, "events", err)
		return
	}
	a.writePage(ctx, w, r, page.Items, page.Page, eventFields(page)...)
}

// eventLookup is the event that the path names. A malformed uid or instance id names nothing, and the
// service answers it as any other that isn't there; false: at isn't a time.
func (a *historyRoutes) eventLookup(r *http.Request) (core.EventLookup, bool) {
	at, ok := epochParam(chi.URLParam(r, "at"))
	q := core.EventLookup{At: time.UnixMilli(at).UTC(), ReadCheck: authz.ReadFilter(a.d.Authz)}
	if s := chi.URLParam(r, "rule"); uidPattern.MatchString(s) {
		q.RuleUID = s
	}
	if s := chi.URLParam(r, "instance"); instanceIDPattern.MatchString(s) {
		q.Instance = s
	}
	q.AckCheck = func(ctx context.Context, rc *core.RequestCtx, ref core.RuleAuthzRef) (bool, error) {
		return authz.Or(a.d.Authz).RuleAllowed(ctx, rc, core.PermAlertAck, ref)
	}
	q.BoardCheck = func(ctx context.Context, rc *core.RequestCtx, uid string) (bool, error) {
		return authz.Or(a.d.Authz).BoardAllowed(ctx, rc, core.PermBoardRead, uid)
	}
	return q, ok
}

func (a *historyRoutes) event(w http.ResponseWriter, r *http.Request) {
	if !a.available(w) {
		return
	}
	ctx := r.Context()
	q, ok := a.eventLookup(r)
	if !ok {
		a.fail(ctx, w, "event", core.ErrNotFound)
		return
	}
	b, err := a.d.AlertHistory.Event(ctx, ruleRC(ctx), q)
	if err != nil {
		a.fail(ctx, w, "event", err)
		return
	}
	a.writeOne(w, r, b)
}
