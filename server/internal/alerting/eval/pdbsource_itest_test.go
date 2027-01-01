//go:build itest

package eval_test

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The PulsusDB source's itests (#570): the evaluator, real Postgres and the lease, with the
// production pdbsource over a strict pulsusfake (or a filtering handler) behind a proxy that
// refuses every path but the query, metadata and runtimeinfo ones (itest:alerting-no-ingest).

const queryIv = time.Minute

// corpus is wire/fixtures/alert-query/corpus.json.
type corpus struct {
	IntervalS int                  `json:"interval_s"`
	Errors    []float64            `json:"errors"`
	Requests  []float64            `json:"requests"`
	Logs      map[string][]float64 `json:"logs"`
	Fanout    map[string][]float64 `json:"fanout"`
	Expect    map[string][][]any   `json:"expect"`
}

func loadCorpus(t *testing.T) corpus {
	t.Helper()
	b, err := os.ReadFile("../../../../wire/fixtures/alert-query/corpus.json")
	if err != nil {
		t.Fatal(err)
	}
	var c corpus
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatal(err)
	}
	if time.Duration(c.IntervalS)*time.Second != queryIv {
		t.Fatalf("corpus interval %d s, want 60", c.IntervalS)
	}
	return c
}

// transition is one expected or recorded state transition.
type transition struct {
	Tick     int
	Labels   map[string]string
	From, To string
}

func (c corpus) expect(t *testing.T, name string) []transition {
	t.Helper()
	var out []transition
	for _, row := range c.Expect[name] {
		tr := transition{Tick: int(row[0].(float64)), Labels: map[string]string{}, From: row[2].(string), To: row[3].(string)}
		for k, v := range row[1].(map[string]any) {
			tr.Labels[k] = v.(string)
		}
		out = append(out, tr)
	}
	return out
}

// secs is a time as the PromQL routes send it: whole seconds, .mmm when not whole.
func secs(t time.Time) string {
	ms := t.UnixMilli()
	s := strconv.FormatInt(ms/1000, 10)
	if r := ms % 1000; r != 0 {
		s += "." + strconv.FormatInt(1000+r, 10)[1:]
	}
	return s
}

func nanos(t time.Time) string { return fmt.Sprintf("%019d", t.UnixNano()) }

// vector is an instant vector body at t: one sample per label set.
func vector(at time.Time, samples ...sample) string {
	parts := make([]string, 0, len(samples))
	for _, s := range samples {
		m, _ := json.Marshal(s.labels)
		parts = append(parts, fmt.Sprintf(`{"metric":%s,"value":[%s,%q]}`, m, secs(at), strconv.FormatFloat(s.v, 'g', -1, 64)))
	}
	return `{"status":"success","data":{"resultType":"vector","result":[` + strings.Join(parts, ",") + `]}}`
}

type sample struct {
	labels map[string]string
	v      float64
}

const unavailable = `{"status":"error","errorType":"unavailable","error":"unavailable"}`

// transcript answers query at `at` on the PromQL (logql false) or LogQL instant route.
func transcript(logql bool, query string, at time.Time, status int, body string) pulsusfake.Transcript {
	m := pulsusfake.Match{Method: http.MethodPost, Paths: []string{"/api/v1/query"}, Query: &query, Form: map[string]string{"time": secs(at)}}
	if logql {
		m = pulsusfake.Match{Method: http.MethodGet, Paths: []string{"/api/logs/v1/query"}, Query: &query, Form: map[string]string{"time": nanos(at)}}
	}
	return pulsusfake.Transcript{Name: fmt.Sprintf("%s@%d", query, at.UnixMilli()), Provenance: pulsusfake.Provenance{Synthetic: "corpus"},
		Match: m, Response: pulsusfake.Response{Status: status, Headers: map[string]string{"Content-Type": "application/json"}, Body: json.RawMessage(body)}}
}

// allowedPaths are the read paths the alerting source may call (ALR-087, T16-008).
var allowedPaths = []string{"/api/v1/query", "/api/logs/v1/query", "/api/v1/query_range", "/api/v1/metadata", "/api/v1/status/runtimeinfo"}

// proxy forwards the allowed paths to next and refuses every other one 403, recording it.
type proxy struct {
	next    http.Handler
	mu      sync.Mutex
	blocked []string
	seen    []seenQuery
}

type seenQuery struct {
	path, query, time string
}

func (p *proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	_ = r.ParseForm()
	p.mu.Lock()
	if !slices.Contains(allowedPaths, r.URL.Path) {
		p.blocked = append(p.blocked, r.Method+" "+r.URL.Path)
		p.mu.Unlock()
		w.WriteHeader(http.StatusForbidden)
		return
	}
	p.seen = append(p.seen, seenQuery{r.URL.Path, r.Form.Get("query"), r.Form.Get("time")})
	p.mu.Unlock()
	p.next.ServeHTTP(w, r)
}

func (p *proxy) queries() []seenQuery {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.seen)
}

func (p *proxy) writes() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.blocked)
}

// startPDB points the organisation's binding at a proxy over h and starts a node whose source is
// the production pdbsource on its own client.
func (e *ienv) startPDB(t *testing.T, h http.Handler) (*node, *proxy, *pdbsource.Source) {
	t.Helper()
	p := &proxy{next: h}
	srv := httptest.NewServer(p)
	t.Cleanup(srv.Close)
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE tenant_bindings SET datasource_url = $1", srv.URL)
	src := pdbsource.New(pdbsource.Options{PulsusDB: pulsusdb.New(pulsusdb.Options{})})
	return e.start(t, nodeOpts{source: src}), p, src
}

// strict fails the test on any request the fake had no transcript for.
func strict(t *testing.T, f *pulsusfake.Fake) {
	t.Cleanup(func() {
		for _, r := range f.Unexpected() {
			t.Errorf("pulsus-fake: unexpected %s %s query=%q time=%q", r.Method, r.Path, r.Form.Get("query"), r.Form.Get("time"))
		}
	})
}

// drive moves the clock to base + k × 60 s for k in [from, to] and waits for every rule's tick k.
func (e *ienv) drive(n *node, ids []uuid.UUID, from, to int) {
	for k := from; k <= to; k++ {
		e.clock.Set(base.Add(time.Duration(k) * queryIv))
		for _, id := range ids {
			n.waitCommit(id, newest(id, queryIv, base).Add(time.Duration(k)*queryIv))
		}
	}
}

// transitions are the rule's state transitions in time order, as corpus ticks from t0.
func (e *ienv) transitions(t *testing.T, id uuid.UUID, t0 time.Time) []transition {
	t.Helper()
	rows := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT (extract(epoch FROM at) * 1000)::bigint::text, labels::text,
		coalesce(from_state, ''), to_state FROM alert_transitions WHERE rule_id = $1 AND kind = 'state' ORDER BY at, to_state`, id)
	var out []transition
	for _, r := range rows {
		ms, _ := strconv.ParseInt(r[0], 10, 64)
		tr := transition{Tick: int((ms - t0.UnixMilli()) / queryIv.Milliseconds()), Labels: map[string]string{}, From: r[2], To: r[3]}
		if err := json.Unmarshal([]byte(r[1]), &tr.Labels); err != nil {
			t.Fatal(err)
		}
		out = append(out, tr)
	}
	return out
}

func sameTransitions(got, want []transition) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i].Tick != want[i].Tick || got[i].From != want[i].From || got[i].To != want[i].To || !maps.Equal(got[i].Labels, want[i].Labels) {
			return false
		}
	}
	return true
}

// instances are the rule's non-placeholder instances: their series labels' service, sorted.
func (e *ienv) services(t *testing.T, id uuid.UUID) []string {
	t.Helper()
	rows := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT coalesce(series_labels->>'service', '') FROM alert_instances
		WHERE rule_id = $1 AND NOT is_placeholder ORDER BY 1`, id)
	var out []string
	for _, r := range rows {
		out = append(out, r[0])
	}
	return out
}

func (e *ienv) lastStatus(id uuid.UUID) string {
	return e.q("SELECT coalesce(last_eval_status, '') FROM alert_rules WHERE id = $1", id)
}

const ratioText = "(sum(rate(errors[5m]))\n) / (sum(rate(requests[5m]))\n)"

// ratioSpec is C = A / B above 0.05 for 2 m, every minute.
func ratioSpec() rulespec.Rule {
	return rulespec.Rule{Title: "ratio", OwnerTeam: "team", Kind: "threshold",
		Queries: []rulespec.Query{{Ref: "A", Lang: "promql", Text: "sum(rate(errors[5m]))"},
			{Ref: "B", Lang: "promql", Text: "sum(rate(requests[5m]))"}, {Ref: "C", Lang: "expression", Text: "A / B"}},
		Condition: rulespec.Condition{Type: "threshold", Ref: ptr("C"), Op: ptr("above"), Value: ptr(0.05)},
		Interval:  "1m", For: "2m", Severity: "SEV2"}
}

// runRatio runs the ratio rule over the corpus ticks 0–7 (503 at the ticks in fail) and returns
// its id, first tick and proxy.
func runRatio(t *testing.T, e *ienv, fail map[int]bool, last int) (uuid.UUID, time.Time, *proxy, *node) {
	cp := loadCorpus(t)
	id := e.createRule(t, ratioSpec())
	t0 := newest(id, queryIv, base)
	var ts []pulsusfake.Transcript
	for k := 0; k <= last; k++ {
		at := t0.Add(time.Duration(k) * queryIv)
		if fail[k] {
			ts = append(ts, transcript(false, ratioText, at, http.StatusServiceUnavailable, unavailable))
			continue
		}
		ts = append(ts, transcript(false, ratioText, at, 200, vector(at, sample{map[string]string{}, cp.Errors[k] / cp.Requests[k]})))
	}
	f := pulsusfake.New(ts, pulsusfake.Options{})
	strict(t, f)
	n, p, _ := e.startPDB(t, f)
	return id, t0, p, n
}

// TestRuleQueryPromRatio is itest:rule-query-exec (issue AC 2): C = A / B through the planner,
// pending at tick 3, firing at 5, resolved at 7; the sent text is the expansion at every tick.
func TestRuleQueryPromRatio(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			id, t0, p, n := runRatio(t, e, nil, 7)
			e.drive(n, []uuid.UUID{id}, 0, 7)
			if got, want := e.transitions(t, id, t0), loadCorpus(t).expect(t, "ratio"); !sameTransitions(got, want) {
				t.Errorf("transitions %+v, want %+v", got, want)
			}
			qs := p.queries()
			if len(qs) < 8 {
				t.Errorf("%d queries, want 8", len(qs))
			}
			for _, q := range qs {
				if q.path != "/api/v1/query" || q.query != ratioText {
					t.Errorf("sent %s %q, want the expansion", q.path, q.query)
				}
			}
		})
	}
}

// TestRuleQueryLogQL is itest:rule-query-exec: a LogQL metric rule on /api/logs/v1/query.
func TestRuleQueryLogQL(t *testing.T) {
	cp := loadCorpus(t)
	const text = `sum by (service) (count_over_time({app="checkout"} |= "error" [5m])) > 10`
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			s := rulespec.Rule{Title: "logs", OwnerTeam: "team", Kind: "threshold",
				Queries:   []rulespec.Query{{Ref: "A", Lang: "logql", Text: text}},
				Condition: rulespec.Condition{Type: "threshold", Ref: ptr("A"), Op: ptr("above"), Value: ptr(0.0)},
				Interval:  "1m", For: "0", Severity: "SEV2", NoData: ptr("ignore")}
			id := e.createRule(t, s)
			t0 := newest(id, queryIv, base)
			var ts []pulsusfake.Transcript
			for k := 0; k <= 3; k++ {
				at := t0.Add(time.Duration(k) * queryIv)
				var ss []sample
				for _, svc := range []string{"cart", "checkout"} {
					if v := cp.Logs[svc][k]; v > 10 {
						ss = append(ss, sample{map[string]string{"service": svc}, v})
					}
				}
				ts = append(ts, transcript(true, text, at, 200, vector(at, ss...)))
			}
			f := pulsusfake.New(ts, pulsusfake.Options{})
			strict(t, f)
			n, p, _ := e.startPDB(t, f)
			e.drive(n, []uuid.UUID{id}, 0, 3)
			if got, want := e.transitions(t, id, t0), cp.expect(t, "logql"); !sameTransitions(got, want) {
				t.Errorf("transitions %+v, want %+v", got, want)
			}
			if got := e.services(t, id); !slices.Equal(got, []string{"checkout"}) {
				t.Errorf("instances %v, want [checkout]", got)
			}
			for _, q := range p.queries() {
				if q.path != "/api/logs/v1/query" || q.query != text {
					t.Errorf("sent %s %q", q.path, q.query)
				}
			}
		})
	}
}

// TestRuleQuery503Twice is itest:rule-query-exec (T16-003): ticks 2 and 3 answer 503; the rule is
// in error at both, enters Error at tick 3 (policy alert), and follows its value again at tick 4.
func TestRuleQuery503Twice(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			id, t0, _, n := runRatio(t, e, map[int]bool{2: true, 3: true}, 4)
			e.drive(n, []uuid.UUID{id}, 0, 1)
			for k := 2; k <= 3; k++ {
				e.drive(n, []uuid.UUID{id}, k, k)
				if st := e.lastStatus(id); st != "error" {
					t.Errorf("tick %d: status %q, want error", k, st)
				}
			}
			var toError []int
			for _, tr := range e.transitions(t, id, t0) {
				if tr.To == "error" {
					toError = append(toError, tr.Tick)
				}
			}
			if !slices.Equal(toError, []int{3}) {
				t.Errorf("error transitions at ticks %v, want [3]", toError)
			}
			e.drive(n, []uuid.UUID{id}, 4, 4)
			if st := e.lastStatus(id); st != "ok" {
				t.Errorf("tick 4: status %q, want ok", st)
			}
			if st := e.q("SELECT state FROM alert_instances WHERE rule_id = $1 AND NOT is_placeholder", id); st != "pending" {
				t.Errorf("tick 4: value instance %q, want pending (0.12 above 0.05)", st)
			}
		})
	}
}

// TestRuleFanOutEquality is itest:rule-query-exec (ALR-098, T16-034): a fan-out in `=` is sent as
// one `=~` query; three instances; b fires at its corpus tick.
func TestRuleFanOutEquality(t *testing.T) {
	cp := loadCorpus(t)
	const text = `sum by (service) (rate(x{service="$service"}[5m]))`
	const sent = `sum by (service) (rate(x{service=~"(?-i:(?:a|b|c))"}[5m]))`
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			s := rulespec.Rule{Title: "fan-out", OwnerTeam: "team", Kind: "threshold",
				Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: text}},
				Condition: rulespec.Condition{Type: "threshold", Ref: ptr("A"), Op: ptr("above"), Value: ptr(1.0)},
				Interval:  "1m", For: "0", Severity: "SEV2",
				Vars:   map[string][]string{"service": {"a", "b", "c"}},
				FanOut: &rulespec.FanOut{Variable: "service", Label: "service", Values: []string{"a", "b", "c"}}}
			id := e.createRule(t, s)
			t0 := newest(id, queryIv, base)
			var ts []pulsusfake.Transcript
			for k := 0; k <= 3; k++ {
				at := t0.Add(time.Duration(k) * queryIv)
				var ss []sample
				for _, svc := range []string{"a", "b", "c"} {
					ss = append(ss, sample{map[string]string{"service": svc}, cp.Fanout[svc][k]})
				}
				ts = append(ts, transcript(false, sent, at, 200, vector(at, ss...)))
			}
			f := pulsusfake.New(ts, pulsusfake.Options{})
			strict(t, f)
			n, _, _ := e.startPDB(t, f)
			e.drive(n, []uuid.UUID{id}, 0, 3)
			if got, want := e.transitions(t, id, t0), cp.expect(t, "fanout"); !sameTransitions(got, want) {
				t.Errorf("transitions %+v, want %+v", got, want)
			}
			if got := e.services(t, id); !slices.Equal(got, []string{"a", "b", "c"}) {
				t.Errorf("instances %v, want [a b c]", got)
			}
		})
	}
}

// regexMatcher reads the value of `service=~"…"` or `service="…"` in a sent query.
var serviceMatcher = regexp.MustCompile(`service(=~|=)("(?:[^"\\]|\\.)*")`)

// seriesHandler answers PromQL instant queries from a series set per tick (by time), filtered
// by the sent service matcher: `=~` an anchored RE2 match, `=` equality (as PulsusDB does).
func seriesHandler(t *testing.T, t0 time.Time, set func(k int) []string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		k := -1
		for i := 0; i < 8; i++ {
			if r.Form.Get("time") == secs(t0.Add(time.Duration(i)*queryIv)) {
				k = i
			}
		}
		m := serviceMatcher.FindStringSubmatch(r.Form.Get("query"))
		if k < 0 || m == nil {
			t.Errorf("unexpected query %q at %q", r.Form.Get("query"), r.Form.Get("time"))
			w.WriteHeader(http.StatusNotFound)
			return
		}
		v, err := strconv.Unquote(m[2])
		if err != nil {
			t.Errorf("matcher %s: %v", m[2], err)
		}
		keep := func(s string) bool { return s == v }
		if m[1] == "=~" {
			re := regexp.MustCompile("^(?:" + v + ")$")
			keep = re.MatchString
		}
		var ss []sample
		for _, s := range set(k) {
			if keep(s) {
				ss = append(ss, sample{map[string]string{"service": s}, 0.5})
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(vector(t0.Add(time.Duration(k)*queryIv), ss...)))
	})
}

// allSeries is the series set of the All tests: prod-c and dev-y appear at tick 3.
func allSeries(k int) []string {
	s := []string{"$__all", "prod-a", "prod-b", "dev-x"}
	if k >= 3 {
		s = append(s, "prod-c", "dev-y")
	}
	return s
}

func fanSpec(text string, vars []string, fan []string, allValue *string) rulespec.Rule {
	return rulespec.Rule{Title: "all", OwnerTeam: "team", Kind: "threshold",
		Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: text}},
		Condition: rulespec.Condition{Type: "threshold", Ref: ptr("A"), Op: ptr("above"), Value: ptr(100.0)},
		Interval:  "1m", For: "0", Severity: "SEV2", Vars: map[string][]string{"service": vars},
		FanOut: &rulespec.FanOut{Variable: "service", Label: "service", Values: fan, AllValue: allValue}}
}

// TestRuleFanOutAllNewValue is itest:rule-query-exec (ALR-098, T16-034): a fan-out over All sends
// its stored regex every tick, so a value that appears later matches; nothing else does.
func TestRuleFanOutAllNewValue(t *testing.T) {
	const sent = `sum by (service) (rate(x{service=~"prod-.+"}[5m]))`
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			all := "prod-.+"
			id := e.createRule(t, fanSpec(`sum by (service) (rate(x{service="$service"}[5m]))`, []string{}, []string{}, &all))
			t0 := newest(id, queryIv, base)
			n, p, _ := e.startPDB(t, seriesHandler(t, t0, allSeries))
			e.drive(n, []uuid.UUID{id}, 0, 2)
			if got := e.services(t, id); !slices.Equal(got, []string{"prod-a", "prod-b"}) {
				t.Errorf("ticks 0-2: instances %v, want [prod-a prod-b]", got)
			}
			e.drive(n, []uuid.UUID{id}, 3, 3)
			if got := e.services(t, id); !slices.Equal(got, []string{"prod-a", "prod-b", "prod-c"}) {
				t.Errorf("tick 3: instances %v, want [prod-a prod-b prod-c]", got)
			}
			for _, q := range p.queries() {
				if q.query != sent {
					t.Errorf("sent %q, want %q every tick", q.query, sent)
				}
			}
			if n := e.n(t, "SELECT count(*)::text FROM alert_instances WHERE rule_id = $1 AND state = 'nodata'", id); n != 0 || e.lastStatus(id) != "ok" {
				t.Errorf("%d nodata instances, status %q", n, e.lastStatus(id))
			}
		})
	}
}

// TestRuleLiteralAll is itest:rule-query-exec (ALR-098): `$__all` in a list is a literal value,
// in a fan-out and in a bound list beside another value.
func TestRuleLiteralAll(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			fan := e.createRule(t, fanSpec(`sum by (service) (rate(x{service="$service"}[5m]))`, []string{"x"}, []string{"$__all"}, nil))
			bound := fanSpec(`sum by (service) (rate(x{service=~"$service"}[5m]))`, []string{"$__all", "prod-a"}, nil, nil)
			bound.FanOut = nil
			bid := e.createRule(t, bound)
			hFan := seriesHandler(t, newest(fan, queryIv, base), allSeries)
			hBound := seriesHandler(t, newest(bid, queryIv, base), allSeries)
			n, p, _ := e.startPDB(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_ = r.ParseForm()
				if strings.Contains(r.Form.Get("query"), "=~") {
					hBound.ServeHTTP(w, r)
					return
				}
				hFan.ServeHTTP(w, r)
			}))
			e.drive(n, []uuid.UUID{fan, bid}, 0, 1)
			if got := e.services(t, fan); !slices.Equal(got, []string{"$__all"}) {
				t.Errorf("fan-out [$__all]: instances %v, want [$__all]", got)
			}
			if got := e.services(t, bid); !slices.Equal(got, []string{"$__all", "prod-a"}) {
				t.Errorf("bound [$__all prod-a]: instances %v, want [$__all prod-a]", got)
			}
			var sent []string
			for _, q := range p.queries() {
				if !slices.Contains(sent, q.query) {
					sent = append(sent, q.query)
				}
			}
			slices.Sort(sent)
			want := []string{`sum by (service) (rate(x{service="$__all"}[5m]))`, `sum by (service) (rate(x{service=~"(?-i:(?:\\$__all|prod-a))"}[5m]))`}
			if !slices.Equal(sent, want) {
				t.Errorf("sent %q, want %q", sent, want)
			}
		})
	}
}

// TestRuleQueryEmpty is itest:rule-query-exec: an empty answer marks noData; a rule that tells of it enters
// NoData at the third, any other stays Normal.
func TestRuleQueryEmpty(t *testing.T) {
	const text = "sum(rate(errors[5m]))"
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			s := rulespec.Rule{Title: "empty", OwnerTeam: "team", Kind: "threshold",
				Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: text}},
				Condition: rulespec.Condition{Type: "threshold", Ref: ptr("A"), Op: ptr("above"), Value: ptr(5.0)},
				Interval:  "1m", For: "0", Severity: "SEV2"}
			s.NoData = ptr("alert")
			alert := e.createRule(t, s)
			s.NoData = nil
			ok := e.createRule(t, s)
			var ts []pulsusfake.Transcript
			for _, id := range []uuid.UUID{alert, ok} {
				t0 := newest(id, queryIv, base)
				for k := 0; k <= 4; k++ {
					at := t0.Add(time.Duration(k) * queryIv)
					body := vector(at, sample{map[string]string{}, 1})
					if k >= 2 {
						body = vector(at)
					}
					ts = append(ts, transcript(false, text, at, 200, body))
				}
			}
			f := pulsusfake.New(ts, pulsusfake.Options{})
			strict(t, f)
			n, _, _ := e.startPDB(t, f)
			e.drive(n, []uuid.UUID{alert, ok}, 0, 4)
			for _, id := range []uuid.UUID{alert, ok} {
				if st := e.lastStatus(id); st != "noData" {
					t.Errorf("status %q, want noData", st)
				}
			}
			if n := e.n(t, "SELECT count(*)::text FROM alert_instances WHERE rule_id = $1 AND state = 'nodata'", alert); n != 1 {
				t.Errorf("noData alert: %d nodata instances, want 1", n)
			}
			if n := e.n(t, "SELECT count(*)::text FROM alert_instances WHERE rule_id = $1 AND state <> 'normal'", ok); n != 0 {
				t.Errorf("without it: %d instances not normal, want 0", n)
			}
		})
	}
}

// TestPanelRuleEqualsQueryRule (ALR-088, #524 acceptance 1): a rule linked to a panel and the same
// rule without links plan the same text and send the same requests relative to their first tick.
func TestPanelRuleEqualsQueryRule(t *testing.T) {
	const text = "sum(rate(errors[$__rate_interval]))"
	const sent = "sum(rate(errors[1m]))"
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			s := rulespec.Rule{Title: "panel", OwnerTeam: "team", Kind: "threshold",
				Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: text, PlanStepMs: ptr(int64(15_000))}},
				Condition: rulespec.Condition{Type: "threshold", Ref: ptr("A"), Op: ptr("above"), Value: ptr(0.5)},
				Interval:  "1m", For: "0", Severity: "SEV2"}
			plain := e.createRule(t, s)
			hash, err := alertlinks.QueryHash([]alertlinks.Query{{Ref: "A", Lang: "promql", Text: text}}, []string{"A"})
			if err != nil {
				t.Fatal(err)
			}
			s.Links = []rulespec.Link{{Board: "checkout", Panel: "p-1", Refs: []string{"A"}, Origin: true,
				Source: rulespec.LinkSource{BoardVersion: 1, QueryHash: hash}}}
			linked := e.createRule(t, s)
			// Below, above, below the threshold: firing at tick 1, resolved at tick 2.
			values := []float64{0.1, 1, 0.1}
			var ts []pulsusfake.Transcript
			for _, id := range []uuid.UUID{plain, linked} {
				for k := 0; k <= 2; k++ {
					at := newest(id, queryIv, base).Add(time.Duration(k) * queryIv)
					ts = append(ts, transcript(false, sent, at, 200, vector(at, sample{map[string]string{}, values[k]})))
				}
			}
			f := pulsusfake.New(ts, pulsusfake.Options{})
			strict(t, f)
			n, p, src := e.startPDB(t, f)
			waitFor(t, 10*time.Second, "both cached", func() bool { return n.inSnapshot(plain, 0) && n.inSnapshot(linked, 0) })
			rp, _ := n.ev.Rule(plain)
			rl, _ := n.ev.Rule(linked)
			pp, err1 := src.Plan(itestCtx(t), rp)
			pl, err2 := src.Plan(itestCtx(t), rl)
			if err1 != nil || err2 != nil || pp != pl || pp.Query != sent {
				t.Errorf("plans %+v, %v and %+v, %v; want equal, %q", pp, err1, pl, err2, sent)
			}
			e.drive(n, []uuid.UUID{plain, linked}, 0, 2)
			rel := func(id uuid.UUID) []string {
				t0 := newest(id, queryIv, base)
				var out []string
				for _, q := range p.queries() {
					for k := 0; k <= 2; k++ {
						if q.time == secs(t0.Add(time.Duration(k)*queryIv)) {
							out = append(out, fmt.Sprintf("%s@%d", q.query, k))
						}
					}
				}
				return out
			}
			if a, b := rel(plain), rel(linked); !reflect.DeepEqual(a, b) || len(a) != 3 {
				t.Errorf("requests %v and %v, want the same three", a, b)
			}
			// The same transitions, relative to each rule's first tick (#524 acceptance 1).
			tp := e.transitions(t, plain, newest(plain, queryIv, base))
			tl := e.transitions(t, linked, newest(linked, queryIv, base))
			want := []transition{{Tick: 1, Labels: map[string]string{}, From: "normal", To: "firing"},
				{Tick: 2, Labels: map[string]string{}, From: "firing", To: "resolved"}}
			if !sameTransitions(tp, tl) || !sameTransitions(tp, want) {
				t.Errorf("transitions %+v and %+v, want both %+v", tp, tl, want)
			}
		})
	}
}

// TestAlertingNoIngest is itest:alerting-no-ingest (ALR-087, T16-008): evaluation only reads; the
// proxy refuses every other path, and the ratio rule's transitions are unchanged through it.
func TestAlertingNoIngest(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			id, t0, p, n := runRatio(t, e, nil, 7)
			e.drive(n, []uuid.UUID{id}, 0, 7)
			if w := p.writes(); len(w) != 0 {
				t.Errorf("write attempts %v, want none", w)
			}
			if len(p.queries()) == 0 {
				t.Error("no query reached PulsusDB")
			}
			if got, want := e.transitions(t, id, t0), loadCorpus(t).expect(t, "ratio"); !sameTransitions(got, want) {
				t.Errorf("transitions %+v, want %+v", got, want)
			}
		})
	}
}

// liveFixture is wire/fixtures/alert-burn/live.json (#684 §5): two ratio series at 1 m, the lead
// ticks first, and the window's expected state changes.
type liveFixture struct {
	Interval  string                    `json:"interval"`
	For       string                    `json:"for"`
	Objective float64                   `json:"objective"`
	Windows   []rulespec.BurnWindowSpec `json:"windows"`
	Lead      int                       `json:"lead"`
	Ticks     int                       `json:"ticks"`
	Series    []struct {
		Labels map[string]string `json:"labels"`
		Values []any             `json:"values"`
	} `json:"series"`
	Expect [][]any `json:"expect"`
}

// burnHandler answers range reads from the fixture, tick 0 of the window at t0, and refuses
// every other path.
func burnHandler(t *testing.T, fx liveFixture, t0 time.Time) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.URL.Path != "/api/v1/query_range" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		sec := func(k string) int64 {
			f, err := strconv.ParseFloat(r.Form.Get(k), 64)
			if err != nil {
				t.Errorf("%s %q: %v", k, r.Form.Get(k), err)
			}
			return int64(f*1000 + 0.5)
		}
		start, end, step := sec("start"), sec("end"), sec("step")
		var parts []string
		for _, s := range fx.Series {
			var pts []string
			for ms := start; ms <= end; ms += step {
				i := fx.Lead + int((ms-t0.UnixMilli())/queryIv.Milliseconds())
				if i < 0 || i >= len(s.Values) {
					continue
				}
				v, ok := s.Values[i].(float64)
				if !ok {
					continue
				}
				pts = append(pts, fmt.Sprintf(`[%s,"%s"]`, secs(time.UnixMilli(ms)), strconv.FormatFloat(v, 'g', -1, 64)))
			}
			if len(pts) > 0 {
				m, _ := json.Marshal(s.Labels)
				parts = append(parts, fmt.Sprintf(`{"metric":%s,"values":[%s]}`, m, strings.Join(pts, ",")))
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"matrix","result":[%s]}}`, strings.Join(parts, ","))
	})
}

// TestBurnLiveMatchesBacktest is itest:alerting-slo-burn (ALR-001, ALR-004; issue AC 1): the
// evaluator over the PulsusDB source fires and resolves the SLO burn rule at exactly the fixture's
// transitions, which the TS backtest of the same file also gives; only query routes are called.
func TestBurnLiveMatchesBacktest(t *testing.T) {
	b, err := os.ReadFile("../../../../wire/fixtures/alert-burn/live.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx liveFixture
	if err := json.Unmarshal(b, &fx); err != nil {
		t.Fatal(err)
	}
	var want []transition
	for _, row := range fx.Expect {
		tr := transition{Tick: int(row[0].(float64)), Labels: map[string]string{}, From: row[2].(string), To: row[3].(string)}
		for k, v := range row[1].(map[string]any) {
			tr.Labels[k] = v.(string)
		}
		want = append(want, tr)
	}
	last := fx.Ticks - fx.Lead - 1
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			s := rulespec.Rule{Title: "checkout burn", OwnerTeam: "team", Kind: "sloBurn",
				Queries: []rulespec.Query{{Ref: "A", Lang: "promql",
					Text: "sum by (service) (rate(errors[5m])) / sum by (service) (rate(requests[5m]))"}},
				Condition: rulespec.Condition{Type: "sloBurn", Ref: ptr("A"), Objective: ptr(fx.Objective), Windows: fx.Windows},
				Interval:  fx.Interval, For: fx.For, Severity: "SEV1"}
			id := e.createRule(t, s)
			t0 := newest(id, queryIv, base)
			n, p, _ := e.startPDB(t, burnHandler(t, fx, t0))
			e.drive(n, []uuid.UUID{id}, 0, last)
			var got []transition
			for _, tr := range e.transitions(t, id, t0) {
				if tr.From != tr.To {
					got = append(got, tr)
				}
			}
			slices.SortStableFunc(got, func(a, b transition) int {
				if a.Tick != b.Tick {
					return a.Tick - b.Tick
				}
				return strings.Compare(a.Labels["service"], b.Labels["service"])
			})
			if !sameTransitions(got, want) {
				t.Errorf("transitions %+v, want %+v", got, want)
			}
			for _, q := range p.queries() {
				if q.path != "/api/v1/query_range" {
					t.Errorf("sent %s, want query_range only", q.path)
				}
			}
			if w := p.writes(); len(w) > 0 {
				t.Errorf("non-query calls %v", w)
			}
		})
	}
}

// fencedWriter writes through the store's fenced transactions under one fence, recording the
// token of every committed write.
type fencedWriter struct {
	db *store.Db
	f  core.Fence
	mu *sync.Mutex
	ok *[]int64
}

func (w fencedWriter) Fence() core.Fence { return w.f }
func (w fencedWriter) MarkProgress()     {}
func (w fencedWriter) Write(ctx context.Context, org core.OrgID, fn func(ctx context.Context, tx eval.Tx) error) error {
	err := w.db.FencedTx(ctx, org, w.f, func(ctx context.Context, tx *store.OrgTx) error { return fn(ctx, tx) })
	if err == nil {
		w.mu.Lock()
		*w.ok = append(*w.ok, w.f.Token)
		w.mu.Unlock()
	}
	return err
}

// TestCancelledSourceAfterDropTermPulsusDB (review r4 #4): TestCancelledSourceAfterDropTerm with
// the production source over a PulsusDB stand-in: the old term's call enters the source with a
// cancelled context and sends no rule query; the rule commits under the new token only.
func TestCancelledSourceAfterDropTermPulsusDB(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			e.createRule(t, defaultSpec())
			p := &proxy{next: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Path == "/api/v1/metadata" {
					_, _ = w.Write([]byte(`{"status":"success","data":{}}`))
					return
				}
				_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[]}}`))
			})}
			srv := httptest.NewServer(p)
			t.Cleanup(srv.Close)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE tenant_bindings SET datasource_url = $1", srv.URL)
			src := &ctxSource{next: pdbsource.New(pdbsource.Options{PulsusDB: pulsusdb.New(pulsusdb.Options{})})}
			reached, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			var cmu sync.Mutex
			var commits []time.Time
			ev := eval.New(eval.Options{DB: e.app, Source: src, Clock: e.clock.Now, Workers: 1,
				OnCommit: func(ci eval.CommitInfo) {
					cmu.Lock()
					commits = append(commits, ci.Tick)
					cmu.Unlock()
				},
				TestBeforeSource: func(_ uuid.UUID, token int64) {
					if token == 1 {
						once.Do(func() { close(reached) })
						<-release
					}
				}})
			defer func() {
				select {
				case <-release:
				default:
					close(release)
				}
			}()
			ctx, cancel := context.WithCancel(itestCtx(t))
			defer cancel()
			if err := ev.Refresh(ctx); err != nil {
				t.Fatal(err)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE job_leases SET fencing = 0 WHERE job_key = $1", core.JobAlertingLeader)
			var mu sync.Mutex
			var written []int64
			lease := func() fencedWriter {
				holder := uuid.New()
				tok, _ := strconv.ParseInt(e.q(`UPDATE job_leases SET holder = $1, fencing = fencing + 1, acquired_at = now(), renewed_at = now(),
					expires_at = now() + interval '1 hour' WHERE job_key = $2 RETURNING fencing::text`, holder, core.JobAlertingLeader), 10, 64)
				return fencedWriter{db: e.app, f: core.Fence{JobKey: core.JobAlertingLeader, Holder: holder, Token: tok}, mu: &mu, ok: &written}
			}
			w1 := lease()
			if w1.f.Token != 1 {
				t.Fatalf("token %d, want 1", w1.f.Token)
			}
			waitFor(t, 10*time.Second, "the token-1 call before the source", func() bool {
				_ = ev.Pass(ctx, w1)
				select {
				case <-reached:
					return true
				default:
					return false
				}
			})
			w2 := lease()
			_ = ev.Pass(ctx, w2) // the term change: dropTerm
			close(release)
			waitFor(t, 5*time.Second, "the token-1 call", func() bool { return len(src.calls()) == 1 })
			time.Sleep(200 * time.Millisecond)
			if calls := src.calls(); len(calls) < 1 || !calls[0] {
				t.Errorf("source calls %v, want the first with its context ended", calls)
			}
			// The metric types cache's fill (/api/v1/metadata) is detached from its caller by design
			// (a shared cache, pulsusdb/prom TypesCache); the rule's query is never sent.
			ruleQueries := func() int {
				n := 0
				for _, q := range p.queries() {
					if q.path == "/api/v1/query" || q.path == "/api/logs/v1/query" {
						n++
					}
				}
				return n
			}
			if n := ruleQueries(); n != 0 {
				t.Errorf("%d rule queries from the old term's call, want 0: %+v", n, p.queries())
			}
			waitFor(t, 10*time.Second, "the commit under token 2", func() bool {
				_ = ev.Pass(ctx, w2)
				cmu.Lock()
				defer cmu.Unlock()
				return len(commits) > 0
			})
			mu.Lock()
			defer mu.Unlock()
			if slices.Contains(written, 1) {
				t.Errorf("writes under token 1: %v", written)
			}
			if n := ruleQueries(); n != 1 {
				t.Errorf("%d rule queries, want 1 (the new term's): %+v", n, p.queries())
			}
		})
	}
}
