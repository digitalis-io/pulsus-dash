package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"math"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

const (
	backtestPath        = "/api/dash/v1/alerting/backtest"
	backtestContextPath = "/api/dash/v1/alerting/backtest/context"
	minute              = int64(60_000)
	// btT0 is 2026-01-01T00:00:00Z, on every minute grid.
	btT0 = int64(1_767_225_600_000)
)

// btCall is one upstream call of the backtest fake.
type btCall struct {
	path, query      string
	start, end, step int64 // ms; 0 for an instant query
	at               int64 // ms; instant queries only
}

// btUpstream is the backtest's PulsusDB stand-in: a range read answers `series` series
// {job="x", i="<n>"} with f(t) at every point of the request's grid; an instant read answers
// {job="x"} with f(at); the metadata route answers no metric.
type btUpstream struct {
	*httptest.Server
	mu     sync.Mutex
	calls  []btCall
	series int
	f      func(t int64) float64
}

func newBtUpstream(t *testing.T, series int, f func(t int64) float64) *btUpstream {
	t.Helper()
	u := &btUpstream{series: series, f: f}
	u.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		c := btCall{path: r.URL.Path, query: r.Form.Get("query")}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/metadata"):
			_, _ = w.Write([]byte(`{"status":"success","data":{}}`))
		case strings.HasSuffix(r.URL.Path, "/query_range"):
			c.start, c.end, c.step = gridParam(r.Form.Get("start")), gridParam(r.Form.Get("end")), stepParam(r.Form.Get("step"))
			var res []string
			for s := range u.series {
				var pts []string
				for ms := c.start; ms <= c.end; ms += c.step {
					pts = append(pts, fmt.Sprintf(`[%s,"%s"]`, strconv.FormatFloat(float64(ms)/1000, 'f', -1, 64),
						strconv.FormatFloat(u.f(ms), 'f', -1, 64)))
				}
				res = append(res, fmt.Sprintf(`{"metric":{"job":"x","i":"%d"},"values":[%s]}`, s, strings.Join(pts, ",")))
			}
			_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"matrix","result":[%s]}}`, strings.Join(res, ","))
		case strings.HasSuffix(r.URL.Path, "/query"):
			c.at = gridParam(r.Form.Get("time"))
			_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"job":"x","i":"0"},"value":[%s,"%s"]}]}}`,
				strconv.FormatFloat(float64(c.at)/1000, 'f', -1, 64), strconv.FormatFloat(u.f(c.at), 'f', -1, 64))
		default:
			_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[]}}`))
		}
		u.mu.Lock()
		u.calls = append(u.calls, c)
		u.mu.Unlock()
	}))
	t.Cleanup(u.Close)
	return u
}

// reads are the range reads so far.
func (u *btUpstream) reads() []btCall {
	u.mu.Lock()
	defer u.mu.Unlock()
	var out []btCall
	for _, c := range u.calls {
		if strings.HasSuffix(c.path, "/query_range") {
			out = append(out, c)
		}
	}
	return out
}

func (u *btUpstream) total() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return len(u.calls)
}

// btAuthz is an authoriser: rules of the teams in writable may be written, the rules of the
// teams in readable read; err fails every check.
type btAuthz struct {
	writable, readable []string
	err                error
}

func (a *btAuthz) ReadableRules(context.Context, *core.RequestCtx) (core.RuleSet, error) {
	return core.RuleSet{OwnerTeams: a.readable}, a.err
}

func (a *btAuthz) RuleAllowed(_ context.Context, _ *core.RequestCtx, p core.Permission, r core.RuleAuthzRef) (bool, error) {
	if a.err != nil {
		return false, a.err
	}
	if p == core.PermRuleRead {
		return slices.Contains(a.readable, r.OwnerTeam), nil
	}
	return slices.Contains(a.writable, r.OwnerTeam), nil
}

func (a *btAuthz) TeamRulesWritable(_ context.Context, _ *core.RequestCtx, team string) (bool, error) {
	return slices.Contains(a.writable, team), a.err
}

// Holds lets every route through: the tests ask about the rule and the board.
func (*btAuthz) Holds(context.Context, *core.RequestCtx, core.Permission) (bool, error) {
	return true, nil
}

func (a *btAuthz) BoardAllowed(context.Context, *core.RequestCtx, core.Permission, string) (bool, error) {
	return false, a.err
}

// btTypes is a TypesSource without metric types that records each read's priority.
type btTypes struct {
	mu   sync.Mutex
	prio []core.Priority
}

func (b *btTypes) Types(_ context.Context, rc *core.RequestCtx) (promplan.MetricTypes, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.prio = append(b.prio, rc.Priority)
	return promplan.MetricTypes{}, nil
}

// btPolicies answers RouteSets with res and records the sets.
type btPolicies struct {
	fakePolicies
	res  policy.RouteSetsResult
	err  error
	sets []map[string]string
	rc   *core.RequestCtx
}

func (p *btPolicies) RouteSets(_ context.Context, rc *core.RequestCtx, sets []map[string]string) (policy.RouteSetsResult, error) {
	p.sets, p.rc = sets, rc
	return p.res, p.err
}

// btIncidents is an IncidentSource with a fixed answer that records its calls.
type btIncidents struct {
	h     core.IncidentHistory
	err   error
	calls []core.IncidentQuery
	rcs   []*core.RequestCtx
}

func (s *btIncidents) History(_ context.Context, rc *core.RequestCtx, q core.IncidentQuery) (core.IncidentHistory, error) {
	s.calls = append(s.calls, q)
	s.rcs = append(s.rcs, rc)
	return s.h, s.err
}

// btDeps are the dependencies a backtest test varies.
type btDeps struct {
	rules     core.AlertRules
	authz     core.Authorizer
	types     promplan.TypesSource
	policies  NotificationPolicies
	incidents core.IncidentSource
	client    pulsusdb.Options
}

// btGateway is a gateway over u whose organisation has the binding demo.
func btGateway(u *btUpstream, d btDeps) http.Handler {
	b := core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: u.URL, Kind: "pulsusdb"}
	view := core.BootstrapView{Org: core.Org{ID: pdbOrg, Slug: "default", Name: "Default organisation"}, Bindings: []core.TenantBinding{b}}
	return New(Deps{
		Logger: slog.New(slog.DiscardHandler), Probe: &fakeProbe{version: 1}, SchemaLatest: 1,
		Bootstrap: func(context.Context) (core.BootstrapView, error) { return view, nil },
		Now:       func() time.Time { return goldenNow },
		PulsusDB:  pulsusdb.New(d.client), Types: d.types, AlertRules: d.rules, Authz: d.authz, Policies: d.policies,
		Incidents: d.incidents, Org: pdbOrg,
	})
}

// btBody is a backtest body of draft over [from, to] for the team payments; extra adds members.
func btBody(draft string, from, to int64, extra string) string {
	return fmt.Sprintf(`{"draft":%s,"ownerTeam":"payments","from":%d,"to":%d%s}`, draft, from, to, extra)
}

// postAccept posts body to path with accept ("" = none).
func postAccept(h http.Handler, path, body, accept string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if accept != "" {
		req.Header.Set("Accept", accept)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// btResult is a decoded 200 JSON backtest body.
type btResult struct {
	Planned struct {
		Query       string `json:"query"`
		ValueType   string `json:"value_type"`
		RateApplied bool   `json:"rate_applied"`
		StepMs      int64  `json:"step_ms"`
	} `json:"planned"`
	Start, End, Step int64
	Frames           []struct {
		Labels     map[string]string `json:"labels"`
		Timestamps []int64           `json:"timestamps"`
		Values     []json.RawMessage `json:"values"`
	} `json:"frames"`
	Completeness struct {
		Truncated bool     `json:"truncated"`
		Warnings  []string `json:"warnings"`
	} `json:"completeness"`
}

func decodeBt(t *testing.T, what string, rec *httptest.ResponseRecorder) btResult {
	t.Helper()
	if rec.Code != http.StatusOK || !strings.HasPrefix(rec.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("%s: %d %q %.300s", what, rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}
	var out btResult
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("%s: %v: %.300s", what, err, rec.Body.String())
	}
	return out
}

// valuesOf is a frame's values as floats (null and "NaN" are NaN).
func valuesOf(t *testing.T, raw []json.RawMessage) []float64 {
	t.Helper()
	out := make([]float64, 0, len(raw))
	for _, r := range raw {
		var f float64
		if err := json.Unmarshal(r, &f); err != nil {
			f = math.NaN()
		}
		out = append(out, f)
	}
	return out
}

// firings is how often a threshold `above 5, for 0` rule enters Firing over values on ts.
func firings(ts []int64, vs []float64) int {
	op, v := "above", 5.0
	r, _ := alertcore.FromSpec(&rulespec.Rule{Kind: "threshold", Condition: rulespec.Condition{Type: "threshold", Op: &op, Value: &v},
		Interval: "1m", For: "0", Severity: "SEV1"})
	st, n := alertcore.NewInstance(), 0
	for i, t := range ts {
		var recs []alertcore.Transition
		st, recs = alertcore.Step(st, alertcore.TickInput{T: t, Result: alertcore.Result{Kind: alertcore.ResultValue, Value: vs[i]}}, r)
		for _, rec := range recs {
			if rec.History && rec.To == alertcore.Firing && rec.From != alertcore.Firing {
				n++
			}
		}
	}
	return n
}

// ruleWithOffset is a saved rule whose id puts its 1 m grid at offset ms (searched from a fixed
// namespace, so the id is the same every run).
func ruleWithOffset(t *testing.T, offset int64) core.AlertRule {
	t.Helper()
	ns := uuid.MustParse("6f1c2b0e-578a-4d1e-9a51-000000000578")
	for i := range 2_000_000 {
		id := uuid.NewSHA1(ns, []byte(strconv.Itoa(i)))
		if offset < 0 && eval.OffsetOf(id, time.Minute) != 0 || eval.OffsetOf(id, time.Minute).Milliseconds() == offset {
			r := testRule()
			r.ID, r.UID, r.OwnerTeam = id, "bt-rule", "payments"
			return r
		}
	}
	t.Fatalf("no id with offset %d", offset)
	return core.AlertRule{}
}

// TestBacktestRoute (#578 §3.3, T16 §4.5): the condition ref planned as the preview plans it, read
// on the interval's grid (not planStepMs's); JSON without the DSF Accept, DSF with it.
func TestBacktestRoute(t *testing.T) {
	u := newBtUpstream(t, 1, func(int64) float64 { return 1 })
	h := btGateway(u, btDeps{})
	draft := promDraft("rate(x[5m])", "1m", `,"planStepMs":15000`)
	from, to := btT0, btT0+599*minute
	res := decodeBt(t, "json", postAccept(h, backtestPath, btBody(draft, from, to, ""), ""))
	if res.Step != minute || res.Start != from || res.End != to || len(res.Frames) != 1 || len(res.Frames[0].Timestamps) != 600 {
		t.Fatalf("grid %d..%d step %d, %d frames", res.Start, res.End, res.Step, len(res.Frames))
	}
	if r := u.reads(); len(r) != 1 || r[0].step != minute || r[0].start != from || r[0].end != to {
		t.Errorf("upstream reads %+v, want one at step 60 s over the window", r)
	}
	if res.Planned.StepMs != 15_000 || res.Planned.ValueType != "unknown" {
		t.Errorf("planned %+v, want step_ms 15000 and value_type unknown", res.Planned)
	}
	pv := postJSON(previewGateway(&previewUpstream{Server: u.Server, calls: map[string]int{}}, pulsusdb.Options{}), previewRoute,
		previewBody(draft, from, to))
	var p struct {
		Planned struct {
			Query string `json:"query"`
		} `json:"planned"`
	}
	if err := json.Unmarshal(pv.Body.Bytes(), &p); err != nil || p.Planned.Query == "" || p.Planned.Query != res.Planned.Query {
		t.Errorf("planned text %q, the preview's %q (%v)", res.Planned.Query, p.Planned.Query, err)
	}
	body := readDSF(t, "dsf", postAccept(h, backtestPath, btBody(draft, from, to, ""), dsfAccept))
	part := onePart(t, "dsf", body)
	if len(part.Series) != 1 || len(part.Series[0].Values) != 600 || part.Planned == nil || !strings.Contains(*part.Planned, res.Planned.Query) {
		t.Errorf("dsf part: %d series, planned %v", len(part.Series), part.Planned)
	}
}

// TestBacktestOffsetGrid (review r1 #3, T16-001): a saved rule reads on its evaluator's grid
// (offset o), a draft on the epoch grid.
func TestBacktestOffsetGrid(t *testing.T) {
	rule := ruleWithOffset(t, -1)
	o := eval.OffsetOf(rule.ID, time.Minute).Milliseconds()
	u := newBtUpstream(t, 1, func(t int64) float64 {
		if t%minute == 0 {
			return 10
		}
		return 0
	})
	h := btGateway(u, btDeps{rules: &fakeRules{rule: rule}})
	draft := promDraft("x", "1m", "")
	saved := decodeBt(t, "saved", postAccept(h, backtestPath, btBody(draft, btT0, btT0+60*minute, `,"ruleUid":"bt-rule"`), ""))
	if saved.Start%minute != o || len(saved.Frames) != 1 {
		t.Fatalf("saved rule grid starts at %d (mod 60 000 = %d), want offset %d", saved.Start, saved.Start%minute, o)
	}
	vs := valuesOf(t, saved.Frames[0].Values)
	if n := firings(saved.Frames[0].Timestamps, vs); n != 0 || slices.Max(vs) != 0 {
		t.Errorf("saved rule: values max %v, %d firings; want all 0 and none", slices.Max(vs), n)
	}
	draftRes := decodeBt(t, "draft", postAccept(h, backtestPath, btBody(draft, btT0, btT0+60*minute, ""), ""))
	if draftRes.Start%minute != 0 || len(draftRes.Frames) != 1 {
		t.Fatalf("draft grid starts at %d", draftRes.Start)
	}
	vs = valuesOf(t, draftRes.Frames[0].Values)
	if n := firings(draftRes.Frames[0].Timestamps, vs); n != 1 || slices.Min(vs) != 10 {
		t.Errorf("draft: values min %v, %d firings; want all 10 and one", slices.Min(vs), n)
	}
}

// TestBacktestPastMatchesEval (review r1 #4): the pastMs read is the grid shifted by −pastMs, and
// its value i is the Past the evaluator's source gives tick i.
func TestBacktestPastMatchesEval(t *testing.T) {
	f := func(t int64) float64 { return float64((t / 1000) % 97) }
	u := newBtUpstream(t, 1, f)
	h := btGateway(u, btDeps{})
	from, to := btT0, btT0+10*minute
	res := decodeBt(t, "past", postAccept(h, backtestPath, btBody(promDraft("x", "1m", ""), from, to, `,"pastMs":90000`), ""))
	if res.Start != from-90_000 || res.Step != minute || len(res.Frames) != 1 || len(res.Frames[0].Timestamps) != 11 {
		t.Fatalf("past grid %d step %d, %d frames; want start %d", res.Start, res.Step, len(res.Frames), from-90_000)
	}
	spec, err := rulespec.Parse([]byte(`{"title":"t","ownerTeam":"payments","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"x"}],` +
		`"condition":{"type":"change","ref":"A","op":"increase","by":1,"byMode":"absolute","over":"90s"},"interval":"1m","for":"0","severity":"SEV1"}`))
	if err != nil {
		t.Fatal(err)
	}
	cr, err := alertcore.FromSpec(&spec)
	if err != nil {
		t.Fatal(err)
	}
	b := core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: u.URL, Kind: "pulsusdb"}
	er := &eval.Rule{Org: pdbOrg, UID: "r", Spec: spec, Core: cr, Interval: time.Minute, Binding: b.ID, Tenant: b}
	src := pdbsource.New(pdbsource.Options{PulsusDB: pulsusdb.New(pulsusdb.Options{})})
	vs := valuesOf(t, res.Frames[0].Values)
	for i := range 11 {
		tick := from + int64(i)*minute
		a, err := src.Eval(context.Background(), er, time.UnixMilli(tick))
		if err != nil || len(a.Series) != 1 || a.Series[0].Past == nil {
			t.Fatalf("eval at tick %d: %+v, %v", i, a, err)
		}
		if *a.Series[0].Past != vs[i] {
			t.Errorf("tick %d: backtest past %v, the evaluator's %v", i, vs[i], *a.Series[0].Past)
		}
	}
}

// TestBacktestZeroTicks (review r4): a chunk with no tick of the rule's grid answers 200
// {"ticks":0} with X-Pulsus-Ticks: 0 whatever the Accept, and reads nothing.
func TestBacktestZeroTicks(t *testing.T) {
	rule := ruleWithOffset(t, 17_000)
	u := newBtUpstream(t, 1, func(int64) float64 { return 1 })
	h := btGateway(u, btDeps{rules: &fakeRules{rule: rule}})
	from := btT0 + 12*60*minute + 18_000 // 12:00:18
	to := from + 58_999                  // 12:01:16.999
	for _, accept := range []string{dsfAccept, ""} {
		rec := postAccept(h, backtestPath, btBody(promDraft("x", "1m", ""), from, to, `,"ruleUid":"bt-rule"`), accept)
		if rec.Code != http.StatusOK || rec.Header().Get("X-Pulsus-Ticks") != "0" || strings.TrimSpace(rec.Body.String()) != `{"ticks":0}` ||
			!strings.HasPrefix(rec.Header().Get("Content-Type"), "application/json") {
			t.Errorf("accept %q: %d %q ticks %q: %s", accept, rec.Code, rec.Header().Get("Content-Type"), rec.Header().Get("X-Pulsus-Ticks"), rec.Body.String())
		}
	}
	if n := len(u.reads()); n != 0 {
		t.Errorf("%d range reads, want none", n)
	}
}

// TestBacktestPreChecks (T16-036): every refusal before the read makes no PulsusDB call.
func TestBacktestPreChecks(t *testing.T) {
	draft := promDraft("x", "1m", "")
	cases := []struct {
		name, body    string
		d             btDeps
		status        int
		code, pointer string
		key           string
	}{
		{"10 001 points", btBody(draft, btT0, btT0+10_000*minute, ""), btDeps{}, 400, "invalid", "/to", "rule.backtest.chunkTooLong"},
		{"no ownerTeam", fmt.Sprintf(`{"draft":%s,"from":%d,"to":%d}`, draft, btT0, btT0+minute), btDeps{}, 400, "invalid", "/ownerTeam", "field.required"},
		{"unknown key", btBody(draft, btT0, btT0+minute, `,"x":1`), btDeps{}, 400, "invalid", "/x", "field.unknown"},
		{"pastMs 0", btBody(draft, btT0, btT0+minute, `,"pastMs":0`), btDeps{}, 400, "invalid", "/pastMs", "field.range"},
		{"pastMs before 0", btBody(draft, 60_000, 120_000, `,"pastMs":120000`), btDeps{}, 400, "invalid", "/pastMs", "field.range"},
		{"draft", btBody(promDraft("x", "10s", ""), btT0, btT0+minute, ""), btDeps{}, 400, "invalid", "/draft/interval", "rule.interval.min"},
		{"deny", btBody(draft, btT0, btT0+minute, ""), btDeps{authz: &btAuthz{writable: []string{"search"}}}, 403, "forbidden", "-", ""},
		{"authoriser error", btBody(draft, btT0, btT0+minute, ""), btDeps{authz: &btAuthz{err: errors.New("down")}}, 503, "unavailable", "-", ""},
		{"unreadable ruleUid", btBody(draft, btT0, btT0+minute, `,"ruleUid":"bt-rule"`),
			btDeps{rules: &fakeRules{rule: core.AlertRule{RuleSummary: core.RuleSummary{UID: "bt-rule"}, OwnerTeam: "search"}},
				authz: &btAuthz{writable: []string{"payments"}, readable: []string{"payments"}}}, 404, "not_found", "/ruleUid", "rule.notFound"},
		{"unknown ruleUid", btBody(draft, btT0, btT0+minute, `,"ruleUid":"bt-rule"`), btDeps{rules: &fakeRules{err: core.ErrNotFound}},
			404, "not_found", "/ruleUid", "rule.notFound"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			u := newBtUpstream(t, 1, func(int64) float64 { return 1 })
			rec := postAccept(btGateway(u, c.d), backtestPath, c.body, "")
			e := wantError(t, c.name, rec, c.status, c.code, c.pointer, c.key)
			if c.status == 403 {
				if access, _ := e.Error.Hint["request_access"].(map[string]any); access["owner_team"] != "payments" {
					t.Errorf("deny: hint %v, want request_access owner_team payments", e.Error.Hint)
				}
			}
			if n := u.total(); n != 0 {
				t.Errorf("%d PulsusDB calls, want 0", n)
			}
		})
	}
}

// TestBacktestSeriesCap: series 501 ends the stream, truncated with backtest.series_cap.
func TestBacktestSeriesCap(t *testing.T) {
	u := newBtUpstream(t, 620, func(int64) float64 { return 1 })
	res := decodeBt(t, "cap", postAccept(btGateway(u, btDeps{}), backtestPath, btBody(promDraft("x", "1m", ""), btT0, btT0+10*minute, ""), ""))
	if len(res.Frames) != 500 || !res.Completeness.Truncated || !slices.Contains(res.Completeness.Warnings, "backtest.series_cap") {
		t.Errorf("%d frames, completeness %+v; want 500, truncated with backtest.series_cap", len(res.Frames), res.Completeness)
	}
}

// btReads records the priority of each backtest range read.
type btReads struct {
	*pulsusdb.Client
	mu   sync.Mutex
	prio []core.Priority
}

func (b *btReads) QueryRange(ctx context.Context, rc *core.RequestCtx, q pulsusdb.RangeQuery) (*pulsusdb.ResultStream, error) {
	b.mu.Lock()
	b.prio = append(b.prio, rc.Priority)
	b.mu.Unlock()
	return b.Client.QueryRange(ctx, rc, q)
}

func (b *btReads) LogQueryRange(ctx context.Context, rc *core.RequestCtx, q pulsusdb.LogRangeQuery) (*pulsusdb.LogResult, error) {
	b.mu.Lock()
	b.prio = append(b.prio, rc.Priority)
	b.mu.Unlock()
	return b.Client.LogQueryRange(ctx, rc, q)
}

// TestBacktestPriority (T16-010): the metric types read and the range reads run as
// PriorityBacktest.
func TestBacktestPriority(t *testing.T) {
	rec := &btReads{}
	prev := backtestReader
	backtestReader = func(c *pulsusdb.Client) rangeReader { rec.Client = c; return rec }
	defer func() { backtestReader = prev }()
	types := &btTypes{}
	u := newBtUpstream(t, 1, func(int64) float64 { return 1 })
	h := btGateway(u, btDeps{types: types})
	for _, extra := range []string{"", `,"pastMs":60000`} {
		decodeBt(t, "priority", postAccept(h, backtestPath, btBody(promDraft("x", "1m", ""), btT0, btT0+10*minute, extra), ""))
	}
	if len(types.prio) == 0 || len(rec.prio) != 2 {
		t.Fatalf("%d types reads, %d range reads; want ≥ 1 and 2", len(types.prio), len(rec.prio))
	}
	for _, p := range append(types.prio, rec.prio...) {
		if p != core.PriorityBacktest {
			t.Errorf("a call at priority %d, want PriorityBacktest", p)
		}
	}
}

// TestBacktestLogQL (#814): a LogQL rule's read is on the rule's ticks in [from, to], wherever the
// bounds lie: off a tick, one tick, a saved rule's offset, shifted back by pastMs.
func TestBacktestLogQL(t *testing.T) {
	const draft = `{"kind":"threshold","queries":[{"ref":"A","lang":"logql","text":"sum(count_over_time({app=\"x\"}[1m]))"}],"condition":{"ref":"A"},"interval":"1m"}`
	saved := ruleWithOffset(t, 17_000)
	for _, c := range []struct {
		name       string
		from, to   int64
		extra      string
		start, end int64
	}{
		{"on ticks", btT0, btT0 + 10*minute, "", btT0, btT0 + 10*minute},
		{"from off a tick", btT0 + 1, btT0 + 10*minute, "", btT0 + minute, btT0 + 10*minute},
		{"to off a tick", btT0, btT0 + 10*minute - 1, "", btT0, btT0 + 9*minute},
		{"both off", btT0 + 1, btT0 + 10*minute + 1, "", btT0 + minute, btT0 + 10*minute},
		{"one tick", btT0 - 5, btT0 + 5, "", btT0, btT0},
		{"a saved rule's offset", btT0, btT0 + 10*minute, `,"ruleUid":"` + saved.UID + `"`, btT0 + 17_000, btT0 + 9*minute + 17_000},
		{"pastMs", btT0 + 1, btT0 + 10*minute, `,"pastMs":90000`, btT0 + minute - 90_000, btT0 + 10*minute - 90_000},
	} {
		t.Run(c.name, func(t *testing.T) {
			u := newBtUpstream(t, 1, func(ms int64) float64 { return float64(ms % 1000) })
			h := btGateway(u, btDeps{rules: &fakeRules{rule: saved}})
			res := decodeBt(t, c.name, postAccept(h, backtestPath, btBody(draft, c.from, c.to, c.extra), ""))
			if res.Start != c.start || res.End != c.end || res.Step != minute || len(res.Frames) != 1 {
				t.Errorf("grid %d..%d step %d, %d frames; want %d..%d", res.Start, res.End, res.Step, len(res.Frames), c.start, c.end)
			}
			if r := u.reads(); len(r) != 1 || !strings.HasPrefix(r[0].path, "/api/logs/") || r[0].start != c.start || r[0].end != c.end {
				t.Errorf("upstream reads %+v, want one of the logs over %d..%d", r, c.start, c.end)
			}
		})
	}
	// Log lines at one tick are still refused as no metric, not as a protocol error.
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"streams","result":[]}}`))
	}))
	t.Cleanup(up.Close)
	lines := strings.Replace(draft, `sum(count_over_time({app=\"x\"}[1m]))`, `{app=\"x\"}`, 1)
	rec := postAccept(btGateway(&btUpstream{Server: up}, btDeps{}), backtestPath, btBody(lines, btT0, btT0, ""), "")
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "rule.preview.notMetric") {
		t.Errorf("log lines at one tick: %d %s", rec.Code, rec.Body)
	}
}

// TestBacktestDSFOffGrid: a chunk whose from is off the rule's grid (a saved rule's offset, a from
// between ticks, a pastMs) answers in DSF with the grid and the values of the JSON answer.
func TestBacktestDSFOffGrid(t *testing.T) {
	const logql = `{"kind":"threshold","queries":[{"ref":"A","lang":"logql","text":"sum(count_over_time({app=\"x\"}[1m]))"}],"condition":{"ref":"A"},"interval":"1m"}`
	saved := ruleWithOffset(t, 17_000)
	uid := `,"ruleUid":"` + saved.UID + `"`
	for _, l := range []struct{ lang, draft string }{{"promql", promDraft("x", "1m", "")}, {"logql", logql}} {
		for _, c := range []struct {
			name  string
			from  int64
			extra string
			start int64
		}{
			{"on ticks", btT0, "", btT0},
			{"from off a tick", btT0 + 1, "", btT0 + minute},
			{"a saved rule's offset", btT0, uid, btT0 + 17_000},
			{"a saved rule, from past its tick", btT0 + 17_001, uid, btT0 + minute + 17_000},
			{"pastMs", btT0, `,"pastMs":90000`, btT0 - 90_000},
			{"pastMs, from off a tick", btT0 + 1, `,"pastMs":90000`, btT0 + minute - 90_000},
			{"pastMs of a saved rule", btT0, uid + `,"pastMs":90000`, btT0 + 17_000 - 90_000},
		} {
			t.Run(l.lang+"/"+c.name, func(t *testing.T) {
				u := newBtUpstream(t, 2, func(ms int64) float64 { return float64(ms / 1000 % 97) })
				h := btGateway(u, btDeps{rules: &fakeRules{rule: saved}})
				body := btBody(l.draft, c.from, btT0+10*minute, c.extra)
				want := decodeBt(t, "json", postAccept(h, backtestPath, body, ""))
				if want.Start != c.start || len(want.Frames) != 2 {
					t.Fatalf("json: start %d, %d frames; want %d and 2", want.Start, len(want.Frames), c.start)
				}
				dsf := readDSF(t, "dsf", postAccept(h, backtestPath, body, dsfAccept))
				if len(dsf.Errors) != 0 {
					t.Fatalf("refused in band: %+v", dsf.Errors)
				}
				part := onePart(t, "dsf", dsf)
				end := part.StartMs + int64(part.Len-1)*part.StepMs
				if part.StartMs != want.Start || end != want.End || part.StepMs != want.Step {
					t.Errorf("dsf grid %d..%d step %d; json %d..%d step %d", part.StartMs, end, part.StepMs, want.Start, want.End, want.Step)
				}
				if part.RequestedStartMs != part.StartMs {
					t.Errorf("requested start %d, want the grid's first tick %d", part.RequestedStartMs, part.StartMs)
				}
				if part.Error != nil || !part.Closed || len(part.Series) != len(want.Frames) {
					t.Fatalf("dsf part: error %+v, closed %v, %d series", part.Error, part.Closed, len(part.Series))
				}
				for i, f := range want.Frames {
					got := part.Series[i]
					labels := map[string]string{}
					for _, kv := range got.Labels {
						labels[kv[0]] = kv[1]
					}
					if !maps.Equal(labels, f.Labels) || !slices.Equal(got.Values, valuesOf(t, f.Values)) || slices.Contains(got.Valid, false) {
						t.Errorf("series %d: dsf %v %v; json %v %s", i, labels, got.Values, f.Labels, f.Values)
					}
				}
			})
		}
	}
}

// TestBacktestCancel (#814): a browser that gives a read up ends it at PulsusDB at once, and a read
// nobody gives up tells PulsusDB to end it after 10 s.
func TestBacktestCancel(t *testing.T) {
	arrived, ended := make(chan string, 1), make(chan struct{})
	u := &btUpstream{}
	u.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/query_range") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"success","data":{}}`))
			return
		}
		_ = r.ParseForm()
		arrived <- r.Form.Get("timeout")
		<-r.Context().Done()
		close(ended)
	}))
	t.Cleanup(u.Close)
	h := btGateway(u, btDeps{})
	ctx, giveUp := context.WithCancel(t.Context())
	req := httptest.NewRequestWithContext(ctx, http.MethodPost, backtestPath,
		strings.NewReader(btBody(promDraft("x", "1m", ""), btT0, btT0+10*minute, "")))
	req.Header.Set("Content-Type", "application/json")
	served, rec := make(chan struct{}), httptest.NewRecorder()
	go func() {
		defer close(served)
		h.ServeHTTP(rec, req)
	}()
	var sent string
	select {
	case sent = <-arrived:
	case <-served:
		t.Fatalf("no read reached PulsusDB: %d %s", rec.Code, rec.Body)
	}
	timeout, err := time.ParseDuration(sent)
	if err != nil || timeout <= 0 || timeout > 10*time.Second {
		t.Errorf("PulsusDB's timeout %v (%v), want at most 10 s", timeout, err)
	}
	giveUp()
	for what, done := range map[string]chan struct{}{"PulsusDB's request": ended, "the route": served} {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatalf("%s did not end 2 s after the browser gave up", what)
		}
	}
}

// TestBacktestContext (review r1 #1): the routing groups of every series and the incident
// history in each of its states.
func TestBacktestContext(t *testing.T) {
	from, to := btT0, btT0+60*minute
	body := func(series string) string {
		return fmt.Sprintf(`{"ownerTeam":"payments","title":"Checkout 5xx","severity":"SEV2","labels":{"team":"a"},"series":%s,"from":%d,"to":%d}`,
			series, from, to)
	}
	withEntities := `[{"labels":{"entity_id":"e2","job":"x"}},{"labels":{"entity_id":"e1"}},{"labels":{"entity_id":"e2","job":"y"}},{"labels":{}}]`
	end := from + 30*minute
	two := core.IncidentHistory{Available: true, Items: []core.Incident{
		{ID: "i1", StartMs: from + 10*minute, EndMs: &end, Entities: []string{"e1"}},
		{ID: "i2", StartMs: from + 40*minute, Entities: []string{"e2", "e3"}},
	}}
	pol := policy.RouteSetsResult{Version: 4, Groups: []policy.GroupTiming{
		{Key: "g0", Timing: policy.Timing{GroupWait: 30 * time.Second, GroupInterval: 5 * time.Minute, RepeatInterval: 4 * time.Hour}},
		{Key: "g1", Timing: policy.Timing{GroupWait: 10 * time.Second, GroupInterval: time.Minute, RepeatInterval: time.Hour}},
	}, Of: [][]int{{0}, {0}, {0, 1}, {1}}}
	type historyJSON struct {
		Available bool  `json:"available"`
		Truncated *bool `json:"truncated"`
		Incidents []struct {
			ID       string   `json:"id"`
			StartMs  int64    `json:"startMs"`
			EndMs    *int64   `json:"endMs"`
			Entities []string `json:"entities"`
		} `json:"incidents"`
	}
	type contextJSON struct {
		Groups []struct {
			Key        string `json:"key"`
			WaitMs     int64  `json:"waitMs"`
			IntervalMs int64  `json:"intervalMs"`
			RepeatMs   int64  `json:"repeatMs"`
		} `json:"groups"`
		SeriesGroups  [][]int     `json:"seriesGroups"`
		PolicyVersion int64       `json:"policyVersion"`
		History       historyJSON `json:"history"`
	}
	run := func(t *testing.T, inc *btIncidents, series string) (contextJSON, *btPolicies, *httptest.ResponseRecorder) {
		t.Helper()
		p := &btPolicies{res: pol}
		u := newBtUpstream(t, 1, func(int64) float64 { return 1 })
		rec := postAccept(btGateway(u, btDeps{policies: p, incidents: inc}), backtestContextPath, body(series), "")
		var out contextJSON
		if rec.Code == http.StatusOK {
			if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
				t.Fatalf("%v: %s", err, rec.Body.String())
			}
		}
		if u.total() != 0 {
			t.Errorf("%d PulsusDB calls, want 0", u.total())
		}
		return out, p, rec
	}

	t.Run("available", func(t *testing.T) {
		inc := &btIncidents{h: two}
		out, p, rec := run(t, inc, withEntities)
		if rec.Code != http.StatusOK {
			t.Fatalf("%d %s", rec.Code, rec.Body.String())
		}
		if len(out.Groups) != 2 || out.Groups[0].Key != "g0" || out.Groups[0].WaitMs != 30_000 || out.Groups[0].IntervalMs != 300_000 ||
			out.Groups[0].RepeatMs != 14_400_000 || out.PolicyVersion != 4 || fmt.Sprint(out.SeriesGroups) != "[[0] [0] [0 1] [1]]" {
			t.Errorf("groups %+v, seriesGroups %v, version %d", out.Groups, out.SeriesGroups, out.PolicyVersion)
		}
		want := []map[string]string{
			{"entity_id": "e2", "job": "x", "team": "a", "severity": "SEV2", "alertname": "Checkout 5xx", "alertstate": "firing", "pulsus_state": "firing"},
			{"entity_id": "e1", "team": "a", "severity": "SEV2", "alertname": "Checkout 5xx", "alertstate": "firing", "pulsus_state": "firing"},
			{"entity_id": "e2", "job": "y", "team": "a", "severity": "SEV2", "alertname": "Checkout 5xx", "alertstate": "firing", "pulsus_state": "firing"},
			{"team": "a", "severity": "SEV2", "alertname": "Checkout 5xx", "alertstate": "firing", "pulsus_state": "firing"},
		}
		if fmt.Sprint(p.sets) != fmt.Sprint(want) || p.rc == nil || p.rc.Org != pdbOrg {
			t.Errorf("routed sets %v\nwant %v", p.sets, want)
		}
		if len(inc.calls) != 1 {
			t.Fatalf("%d incident reads, want 1", len(inc.calls))
		}
		q := inc.calls[0]
		if fmt.Sprint(q.Entities) != "[e1 e2]" || q.FromMs != from-30*minute || q.ToMs != to || q.Limit != 1000 || inc.rcs[0].Org != pdbOrg {
			t.Errorf("incident query %+v (org %v)", q, inc.rcs[0].Org)
		}
		h := out.History
		if !h.Available || h.Truncated == nil || *h.Truncated || len(h.Incidents) != 2 || h.Incidents[0].ID != "i1" ||
			h.Incidents[0].EndMs == nil || *h.Incidents[0].EndMs != end || h.Incidents[1].EndMs != nil ||
			fmt.Sprint(h.Incidents[1].Entities) != "[e2 e3]" {
			t.Errorf("history %+v", h)
		}
	})
	t.Run("none", func(t *testing.T) {
		out, _, rec := run(t, &btIncidents{h: core.IncidentHistory{Available: true}}, withEntities)
		if rec.Code != http.StatusOK || !out.History.Available || out.History.Incidents == nil || len(out.History.Incidents) != 0 ||
			!strings.Contains(rec.Body.String(), `"incidents":[]`) {
			t.Errorf("no incidents: %d %s", rec.Code, rec.Body.String())
		}
	})
	t.Run("unavailable", func(t *testing.T) {
		_, _, rec := run(t, &btIncidents{h: core.IncidentHistory{}}, withEntities)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"history":{"available":false}`) {
			t.Errorf("unavailable: %d %s", rec.Code, rec.Body.String())
		}
	})
	t.Run("no entities", func(t *testing.T) {
		inc := &btIncidents{h: two}
		_, _, rec := run(t, inc, `[{"labels":{"job":"x"}},{"labels":{}}]`)
		if rec.Code != http.StatusOK || len(inc.calls) != 0 || !strings.Contains(rec.Body.String(), `"history":{"available":true,"truncated":false,"incidents":[]}`) {
			t.Errorf("no entities: %d calls, %d %s", len(inc.calls), rec.Code, rec.Body.String())
		}
	})
	t.Run("source error", func(t *testing.T) {
		_, _, rec := run(t, &btIncidents{err: errors.New("down")}, withEntities)
		wantError(t, "source error", rec, http.StatusServiceUnavailable, "unavailable", "-", "")
	})
	t.Run("502 series", func(t *testing.T) {
		s := "[" + strings.TrimSuffix(strings.Repeat(`{"labels":{}},`, 502), ",") + "]"
		_, _, rec := run(t, &btIncidents{h: two}, s)
		wantError(t, "502 series", rec, http.StatusBadRequest, "invalid", "/series", "field.range")
	})
	t.Run("deny", func(t *testing.T) {
		u := newBtUpstream(t, 1, func(int64) float64 { return 1 })
		inc := &btIncidents{h: two}
		rec := postAccept(btGateway(u, btDeps{policies: &btPolicies{res: pol}, incidents: inc, authz: &btAuthz{writable: []string{"search"}}}),
			backtestContextPath, body(withEntities), "")
		wantError(t, "deny", rec, http.StatusForbidden, "forbidden", "-", "")
		if len(inc.calls) != 0 {
			t.Errorf("a denied context read incidents")
		}
	})
}
