package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestParseQueries (#576 §3.2): every refusal of the state and history routes' query parameters
// is its exact {pointer, message key}; the valid forms parse, and the rule list's state filter
// takes each of the seven rule states and nothing else.
func TestParseQueries(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	ms := func(t time.Time) string { return strconv.FormatInt(t.UnixMilli(), 10) }
	repeat := func(name, value string, n int) string {
		var b strings.Builder
		for i := range n {
			if i > 0 {
				b.WriteByte('&')
			}
			b.WriteString(name + "=" + url.QueryEscape(fmt.Sprintf(value, i)))
		}
		return b.String()
	}
	instance := strings.Repeat("ab", 16)
	type row struct {
		name, route, query, pointer, key string
	}
	rows := []row{
		{"bad state", "instances", "state=bogus", "/state", "alerts.query.state.invalid"},
		{"empty state", "instances", "state=", "/state", "alerts.query.state.invalid"},
		{"empty state item", "instances", "state=firing,,pending", "/state", "alerts.query.state.invalid"},
		{"label without operator", "instances", "labels=env", "/labels", "alerts.query.labels.invalid"},
		{"label without name", "instances", "labels=%3Dprod", "/labels", "alerts.query.labels.invalid"},
		{"21 labels", "instances", repeat("labels", "k%d=v", 21), "/labels", "alerts.query.labels.invalid"},
		{"51 rules", "instances", repeat("rule", "r-%d", 51), "/rule", "alerts.query.rule.invalid"},
		{"bad rule uid", "instances", "rule=Bad_UID", "/rule", "alerts.query.rule.invalid"},
		{"limit 0", "instances", "limit=0", "/limit", "alerts.query.limit.invalid"},
		{"limit 501", "instances", "limit=501", "/limit", "alerts.query.limit.invalid"},
		{"limit not a number", "instances", "limit=ten", "/limit", "alerts.query.limit.invalid"},
		{"long cursor", "instances", "cursor=" + strings.Repeat("A", 1025), "/cursor", "history.cursor.invalid"},
		{"instances valid", "instances", "rule=r-1&rule=r-2&state=firing,pending&labels=env%3Dprod&labels=tier!%3Da&limit=500", "", ""},
		{"from equals to", "history", "from=" + ms(now.Add(-time.Hour)) + "&to=" + ms(now.Add(-time.Hour)), "/from", "history.window.invalid"},
		{"from after to", "history", "from=" + ms(now) + "&to=" + ms(now.Add(-time.Hour)), "/from", "history.window.invalid"},
		{"401 days", "history", "from=" + ms(now.Add(-401*24*time.Hour)) + "&to=" + ms(now), "/from", "history.window.tooLong"},
		{"to in the future", "history", "to=" + ms(now.Add(2*time.Minute)), "/to", "history.window.invalid"},
		{"from not a number", "history", "from=yesterday", "/from", "alerts.query.from.invalid"},
		{"bad kind", "history", "kind=both", "/kind", "alerts.query.kind.invalid"},
		{"bad instance", "history", "instance=xyz", "/instance", "alerts.query.instance.invalid"},
		{"history limit 1001", "history", "limit=1001", "/limit", "alerts.query.limit.invalid"},
		{"history valid", "history", "from=" + ms(now.Add(-400*24*time.Hour)) + "&to=" + ms(now) + "&kind=state&limit=1000&instance=" + instance, "", ""},
		{"notifications limit 201", "notifications", "limit=201", "/limit", "alerts.query.limit.invalid"},
		{"notifications valid", "notifications", "limit=200&instance=" + instance, "", ""},
		{"attempts limit 101", "attempts", "limit=101", "/limit", "alerts.query.limit.invalid"},
		{"attempts valid", "attempts", "limit=100", "", ""},
		{"rule list state", "rules", "state=burning", "/state", "rules.state.invalid"},
	}
	for _, r := range rows {
		t.Run(r.name, func(t *testing.T) {
			q, err := url.ParseQuery(r.query)
			if err != nil {
				t.Fatal(err)
			}
			var e *reqError
			switch r.route {
			case "instances":
				_, e = parseInstanceQuery(q)
			case "history":
				_, e = parseHistoryQuery(q, now, historyLimits{def: 200, max: 1000}, true)
			case "notifications":
				_, e = parseHistoryQuery(q, now, historyLimits{def: 50, max: 200}, false)
			case "attempts":
				_, _, e = parseAttemptsQuery(q)
			case "rules":
				_, _, e = listRuleParams(httptest.NewRequest("GET", rulesRoute+"?"+r.query, nil))
			}
			got := ""
			if e != nil {
				if e.body.Fields == nil || len(*e.body.Fields) != 1 {
					t.Fatalf("error %+v has no single field", e.body)
				}
				f := (*e.body.Fields)[0]
				got = f.Pointer + " " + f.MessageKey
			}
			want := ""
			if r.key != "" {
				want = r.pointer + " " + r.key
			}
			if got != want {
				t.Errorf("%s ?%.80s = %q, want %q", r.route, r.query, got, want)
			}
		})
	}
	t.Run("parsed values", func(t *testing.T) {
		q, _ := url.ParseQuery("rule=r-1&rule=r-2&state=firing,pending&labels=env%3Dprod&labels=tier!%3Da&limit=7")
		iq, e := parseInstanceQuery(q)
		if e != nil {
			t.Fatal(e.body)
		}
		want := []core.LabelMatcher{{Name: "env", Value: "prod"}, {Name: "tier", Value: "a", Negate: true}}
		if len(iq.Rules) != 2 || len(iq.States) != 2 || iq.Limit != 7 || fmt.Sprint(iq.Labels) != fmt.Sprint(want) {
			t.Errorf("instance query %+v", iq)
		}
		if iq, _ := parseInstanceQuery(url.Values{}); iq.States != nil || iq.Limit != 100 {
			t.Errorf("defaults %+v, want every state but normal (nil) and limit 100", iq)
		}
		hq, e := parseHistoryQuery(url.Values{}, now, historyLimits{def: 200, max: 1000}, true)
		if e != nil {
			t.Fatal(e.body)
		}
		if hq.From == nil || hq.To == nil || !hq.To.Equal(now) || !hq.From.Equal(now.Add(-24*time.Hour)) || hq.Kind != core.HistoryAll || hq.Limit != 200 {
			t.Errorf("default window %+v, want the last 24 h, kind all, limit 200", hq)
		}
		// A continuation leaves an absent window to the cursor.
		hq, _ = parseHistoryQuery(url.Values{"cursor": {"abc"}}, now, historyLimits{def: 50, max: 200}, false)
		if hq.From != nil || hq.To != nil || hq.Cursor != "abc" || hq.Limit != 50 {
			t.Errorf("continuation %+v, want no window and the cursor", hq)
		}
		if c, n, _ := parseAttemptsQuery(url.Values{}); c != "" || n != 50 {
			t.Errorf("attempts defaults %q %d, want no cursor and 50", c, n)
		}
	})
	t.Run("seven rule states", func(t *testing.T) {
		for _, s := range core.RuleStates {
			f, _, e := listRuleParams(httptest.NewRequest("GET", rulesRoute+"?state="+s, nil))
			if e != nil || len(f.States) != 1 || f.States[0] != s {
				t.Errorf("state=%s: %+v %v", s, f.States, e)
			}
		}
		f, _, e := listRuleParams(httptest.NewRequest("GET", rulesRoute+"?state=firing,paused", nil))
		if e != nil || len(f.States) != 2 {
			t.Errorf("state=firing,paused: %+v %v", f.States, e)
		}
	})
}

// stateAtPage is a core.StateAtPage of fixed rows, or an error.
type stateAtPage struct {
	rows []string
	err  error
}

func (p stateAtPage) Encode(context.Context, int) ([]json.RawMessage, error) {
	if p.err != nil {
		return nil, p.err
	}
	out := make([]json.RawMessage, len(p.rows))
	for i, r := range p.rows {
		out[i] = json.RawMessage(r)
	}
	return out, nil
}

// stateAtHistory is a core.AlertHistory whose StateAt records its query and answers res or err.
type stateAtHistory struct {
	core.AlertHistory
	q     *core.StateAtQuery
	res   core.StateAtResult
	err   error
	calls int
}

func (h *stateAtHistory) StateAt(_ context.Context, _ *core.RequestCtx, q core.StateAtQuery) (core.StateAtResult, error) {
	h.calls++
	h.q = &q
	return h.res, h.err
}

// TestStateAtRoute (#666 §3.2): the parameter refusals, the 422 and 503 answers with their keys
// and hints, and a 200 streamed from the service's pages in order with Cache-Control no-store; the
// service gets a read check and the parsed time and rules.
func TestStateAtRoute(t *testing.T) {
	org := core.OrgID(uuid.MustParse("11111111-1111-1111-1111-111111111111"))
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	ms := func(t time.Time) string { return strconv.FormatInt(t.UnixMilli(), 10) }
	do := func(svc core.AlertHistory, query string) (*httptest.ResponseRecorder, map[string]any) {
		h := New(Deps{AlertHistory: svc, Org: org, Now: func() time.Time { return now }})
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/dash/v1/alerting/state-at"+query, nil))
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec, out
	}
	errOf := func(b map[string]any) (code, pointer, key string, hint map[string]any) {
		e, _ := b["error"].(map[string]any)
		code, _ = e["code"].(string)
		hint, _ = e["hint"].(map[string]any)
		if fs, ok := e["fields"].([]any); ok && len(fs) == 1 {
			m, _ := fs[0].(map[string]any)
			pointer, _ = m["pointer"].(string)
			key, _ = m["message_key"].(string)
		}
		return code, pointer, key, hint
	}
	t51 := make([]string, 51)
	for i := range t51 {
		t51[i] = fmt.Sprintf("rule=r-%d", i)
	}
	t.Run("parameters", func(t *testing.T) {
		for _, c := range []struct{ name, query, pointer, key string }{
			{"t absent", "", "/t", "alerts.query.t.invalid"},
			{"t repeated", "?t=" + ms(now) + "&t=" + ms(now), "/t", "alerts.query.t.invalid"},
			{"t not epoch ms", "?t=yesterday", "/t", "alerts.query.t.invalid"},
			{"t in the future", "?t=" + ms(now.Add(61*time.Second)), "/t", "alerts.query.t.invalid"},
			{"51 rules", "?t=" + ms(now) + "&" + strings.Join(t51, "&"), "/rule", "alerts.query.rule.invalid"},
			{"bad rule uid", "?t=" + ms(now) + "&rule=Bad_UID", "/rule", "alerts.query.rule.invalid"},
		} {
			svc := &stateAtHistory{}
			rec, b := do(svc, c.query)
			if _, p, k, _ := errOf(b); rec.Code != http.StatusBadRequest || p != c.pointer || k != c.key || svc.calls != 0 {
				t.Errorf("%s: %d %s %s (calls %d), want 400 %s %s", c.name, rec.Code, p, k, svc.calls, c.pointer, c.key)
			}
		}
	})
	t.Run("answers", func(t *testing.T) {
		oldest := now.Add(-time.Hour)
		for _, c := range []struct {
			name                    string
			err                     error
			status                  int
			code, pointer, key, hnt string
			hintVal                 any
		}{
			{"out of retention", &core.StateAtRange{Oldest: oldest}, 422, "invalid", "/t", "alerts.stateAt.outOfRetention", "oldest", float64(oldest.UnixMilli())},
			{"incomplete", &core.StateAtIncomplete{Reason: core.StateAtEvaluatorGap}, 422, "invalid", "/t", "alerts.stateAt.incomplete", "reason", "evaluatorGap"},
			{"too broad", core.ErrStateAtTooBroad, 422, "too_broad", "/rule", "alerts.stateAt.tooBroad", "", nil},
			{"scope", core.ErrScopeDenied, 403, "scope_denied", "", "", "reason", "scope.restricted"},
			{"timeout", &core.HistoryUnavailable{Reason: core.ReasonQueryTimeout}, 503, "unavailable", "", "", "reason", "query_timeout"},
			{"authoriser", errors.New("authoriser down"), 503, "unavailable", "", "", "reason", "store_unavailable"},
		} {
			svc := &stateAtHistory{err: c.err}
			rec, b := do(svc, "?t="+ms(now)+"&rule=r-1")
			code, p, k, h := errOf(b)
			if rec.Code != c.status || code != c.code || p != c.pointer || k != c.key || (c.hnt != "" && h[c.hnt] != c.hintVal) {
				t.Errorf("%s: %d %s %s %s %v, want %d %s %s %s %s=%v", c.name, rec.Code, code, p, k, h, c.status, c.code, c.pointer, c.key, c.hnt, c.hintVal)
			}
		}
	})
	t.Run("200", func(t *testing.T) {
		at := now.Add(-time.Hour)
		svc := &stateAtHistory{res: core.StateAtResult{Pages: []core.StateAtPage{stateAtPage{rows: []string{`{"n":1}`, `{"n":2}`}},
			stateAtPage{}, stateAtPage{rows: []string{`{"n":3}`}}}}}
		rec, b := do(svc, "?t="+ms(at)+"&rule=r-1&rule=r-2")
		if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" || !strings.HasPrefix(rec.Header().Get("Content-Type"), "application/json") {
			t.Fatalf("%d %v %s", rec.Code, rec.Header(), rec.Body.Bytes())
		}
		if got, want := strings.TrimSpace(rec.Body.String()), `{"t":`+ms(at)+`,"rows":[{"n":1},{"n":2},{"n":3}]}`; got != want {
			t.Errorf("body %s, want %s", got, want)
		}
		if b["t"] != float64(at.UnixMilli()) || svc.q == nil || !svc.q.T.Equal(at) || fmt.Sprint(svc.q.Rules) != "[r-1 r-2]" || svc.q.ReadCheck == nil {
			t.Errorf("query %+v, want t, both rules and a read check", svc.q)
		}
		empty := &stateAtHistory{}
		if rec, _ := do(empty, "?t="+ms(at)); rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"t":`+ms(at)+`,"rows":[]}` {
			t.Errorf("empty: %d %s", rec.Code, rec.Body.Bytes())
		}
	})
	t.Run("encode failures", func(t *testing.T) {
		// The first page fails before any byte: 503 with the reason.
		first := &stateAtHistory{res: core.StateAtResult{Pages: []core.StateAtPage{stateAtPage{err: &core.HistoryUnavailable{Reason: core.ReasonRedactionFailed}}}}}
		rec, b := do(first, "?t="+ms(now))
		if _, _, _, h := errOf(b); rec.Code != http.StatusServiceUnavailable || h["reason"] != core.ReasonRedactionFailed {
			t.Errorf("first page failure: %d %s, want 503 redaction_policy_failed", rec.Code, rec.Body.Bytes())
		}
		// A later page fails after the first byte: the handler aborts the response.
		later := &stateAtHistory{res: core.StateAtResult{Pages: []core.StateAtPage{stateAtPage{rows: []string{`{"n":1}`}},
			stateAtPage{err: errors.New("boom")}}}}
		h := New(Deps{AlertHistory: later, Org: org, Now: func() time.Time { return now }})
		aborted := func() (v any) {
			defer func() { v = recover() }()
			h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/dash/v1/alerting/state-at?t="+ms(now), nil))
			return nil
		}()
		if aborted != http.ErrAbortHandler {
			t.Errorf("later page failure recovered %v, want http.ErrAbortHandler", aborted)
		}
	})
}
