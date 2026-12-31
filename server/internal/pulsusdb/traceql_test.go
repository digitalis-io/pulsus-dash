package pulsusdb

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
)

// traceGrid is 12:00 to 12:03 on 2026-01-01, at a minute.
func traceGrid() Grid { return Grid{Start: 1767268800000, End: 1767268980000, Step: 60_000} }

// anySource answers every call of the search over traces with nothing.
func anySource(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, `{}`)
}

type traceCall struct {
	name, path string
	run        func(ctx context.Context, c *Client, rc *core.RequestCtx) error
	form       string // the parameters, sorted
}

const someTraces = `{ .a = "b" }`

func traceCalls() []traceCall {
	return []traceCall{
		{"search", "/api/traces/v1/search", func(ctx context.Context, c *Client, rc *core.RequestCtx) error {
			_, err := c.TraceSearch(ctx, rc, TraceSearchQuery{Query: someTraces, StartNs: 1767268800000000000, EndNs: 1767272400000000000, Limit: 50})
			return err
		}, `end=1767272400000000000 limit=51 q={ .a = "b" } spss=100 start=1767268800000000000`},
		{"numbers", "/api/traces/v1/metrics/query_range", func(ctx context.Context, c *Client, rc *core.RequestCtx) error {
			_, _, err := c.TraceMetricsRange(ctx, rc, TraceMetricsQuery{Query: someTraces + " | rate()", Grid: traceGrid()})
			return err
		}, `end=1767268980000000000 q={ .a = "b" } | rate() start=1767268800000000000 step=60000ms`},
		{"tags", "/api/traces/v1/tags", func(ctx context.Context, c *Client, rc *core.RequestCtx) error {
			_, err := c.TraceTags(ctx, rc, "", func(string) bool { return true })
			return err
		}, ``},
		{"tags of a scope", "/api/traces/v1/tags", func(ctx context.Context, c *Client, rc *core.RequestCtx) error {
			_, err := c.TraceTags(ctx, rc, "instrumentation", func(string) bool { return true })
			return err
		}, `scope=instrumentation`},
		{"values", "/api/traces/v1/tag/span.a%2Fb%20c/values", func(ctx context.Context, c *Client, rc *core.RequestCtx) error {
			_, err := c.TraceTagValues(ctx, rc, TraceValuesQuery{Tag: "span.a/b c", Query: someTraces, StartNs: 1, EndNs: 2, Limit: 10})
			return err
		}, `end=0000000000000000002 q={ .a = "b" } start=0000000000000000001`},
		{"values of all", "/api/traces/v1/tag/status/values", func(ctx context.Context, c *Client, rc *core.RequestCtx) error {
			_, err := c.TraceTagValues(ctx, rc, TraceValuesQuery{Tag: "status", StartNs: 1, EndNs: 2, Limit: 10})
			return err
		}, `end=0000000000000000002 start=0000000000000000001`},
		{"numbers over all of a time", "/api/traces/v1/metrics/query", func(ctx context.Context, c *Client, rc *core.RequestCtx) error {
			_, _, err := c.TraceNumbers(ctx, rc, TraceNumbersQuery{Query: someTraces + " | count_over_time()", StartNs: 1767268800000000000, EndNs: 1767272400000000000})
			return err
		}, `end=1767272400000000000 q={ .a = "b" } | count_over_time() start=1767268800000000000`},
		{"steps", "/api/traces/v1/search", func(ctx context.Context, c *Client, rc *core.RequestCtx) error {
			return c.TraceSteps(ctx, rc, TraceStepsQuery{IDs: []string{"0a", "0b"}, Attributes: []traces.Attribute{{Scope: "span", Key: "x y"}, {Key: "name"}}, StartNs: 1, EndNs: 2}, func(*StepsOf) {})
		}, `end=0000000000000000002 limit=2 q={ trace:id =~ "0a|0b" } | select(span:parentID, name, kind, status, span."x y") spss=100 start=0000000000000000001`},
	}
}

// unit:trace-calls (T06-005, T06-006, T06-031): each call is one GET with these parameters, decorated from the binding, and none
// is made for a restricted scope, a reserved name or a wrong input.
func TestTraceCalls(t *testing.T) {
	u := newUpstream(t, anySource)
	c := New(Options{Secrets: secretsOf(map[string]string{"env:C": "user:pw-secret-1"})})
	rc := rcFor(decoratedBinding(u.URL))
	ctx := ctxWithin(t, 10*time.Second)
	for i, cl := range traceCalls() {
		if err := cl.run(ctx, c, rc); err != nil {
			t.Fatalf("%s: %v", cl.name, err)
		}
		rs := u.requests()
		if len(rs) != i+1 {
			t.Fatalf("%s: %d requests", cl.name, len(rs)-i)
		}
		r := rs[i]
		var form []string
		for k, v := range r.Form {
			form = append(form, k+"="+strings.Join(v, ","))
		}
		slices.Sort(form)
		if r.Method != http.MethodGet || r.Path != cl.path || strings.Join(form, " ") != cl.form {
			t.Errorf("%s: %s %s %s", cl.name, r.Method, r.Path, form)
		}
		wantDecorated(t, cl.name, r)
	}
	before := len(u.requests())
	scoped := *rc
	scoped.Scope = core.ScopedTenant()
	for _, cl := range traceCalls() {
		if err := cl.run(ctx, c, &scoped); kindOf(err) != KindScopeDenied {
			t.Errorf("%s in a restricted scope: %v", cl.name, err)
		}
	}
	search := func(q TraceSearchQuery) error { _, err := c.TraceSearch(ctx, rc, q); return err }
	if err := search(TraceSearchQuery{Query: `{ .a = "ALERTS" }`, StartNs: 1, EndNs: 2, Limit: 1}); kindOf(err) != KindVirtual {
		t.Errorf("a reserved name: %v", err)
	}
	_, _, gridErr := c.TraceMetricsRange(ctx, rc, TraceMetricsQuery{Query: "{ } | rate()", Grid: Grid{Start: 1, End: 0, Step: 5}})
	for name, err := range map[string]error{
		"no limit":  search(TraceSearchQuery{Query: "{ }", StartNs: 1, EndNs: 2}),
		"limit":     search(TraceSearchQuery{Query: "{ }", StartNs: 1, EndNs: 2, Limit: MaxTraceLimit + 1}),
		"backwards": search(TraceSearchQuery{Query: "{ }", StartNs: 3, EndNs: 2, Limit: 1}),
		"grid":      gridErr,
	} {
		if kindOf(err) != KindProtocol {
			t.Errorf("%s: %v", name, err)
		}
	}
	if n := len(u.requests()) - before; n != 0 {
		t.Errorf("%d requests for what is refused", n)
	}
}

// T06-009: a call is sent again only while no body has begun, and the place of the tenant is given back at every end.
func TestTraceRetriesAndPlaces(t *testing.T) {
	for _, cl := range traceCalls() {
		answers := []http.HandlerFunc{
			answer(503, `{"errorType":"unavailable","error":"later"}`), // sent again
			anySource,
			func(w http.ResponseWriter, _ *http.Request) { // breaks off in its body: not sent again
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"traces":[`)
				_ = http.NewResponseController(w).Flush()
				panic(http.ErrAbortHandler)
			},
			anySource,
		}
		n := 0
		u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) { n++; answers[n-1](w, r) })
		clock := newFakeClock()
		c := New(Options{TenantConcurrency: 1, Now: clock.Now, Sleep: func(context.Context, time.Duration) error { return nil }})
		rc := rcFor(testBinding(u.URL))
		for range 20 { // so that the budget has room for one
			c.budget.record(budgetKey(clusterKey(u.URL), classInteractive), clock.Now(), false)
		}
		ctx := context.Background()
		if err := cl.run(ctx, c, rc); err != nil || n != 2 {
			t.Fatalf("%s: a 503 first: %v after %d", cl.name, err, n)
		}
		if err := cl.run(ctx, c, rc); kindOf(err) != KindProtocol || n != 3 {
			t.Errorf("%s: a body that breaks off: %v after %d", cl.name, err, n)
		}
		if err := cl.run(ctx, c, rc); err != nil || n != 4 {
			t.Errorf("%s: afterwards: %v after %d", cl.name, err, n)
		}
	}
}

func search(t *testing.T, body string, limit int) (*TraceSearchResult, error) {
	t.Helper()
	u := newUpstream(t, answer(200, body, "X-Pulsus-Query-Id", "q-1"))
	return New(Options{}).TraceSearch(ctxWithin(t, 10*time.Second), rcFor(testBinding(u.URL)), TraceSearchQuery{Query: "{ }", StartNs: 1, EndNs: 2, Limit: limit, Status: true})
}

// step is a step in the form of the source's answers of 2026-12-31.
func step(ns, status string) string {
	attrs := ""
	if status != "" {
		attrs = `{"key":"status","value":{"stringValue":"` + status + `"}}`
	}
	return `{"attributes":[` + attrs + `],"durationNanos":"` + ns + `","spanID":"9dce123a37d457ea","startTimeUnixNano":"1767268800000000000"}`
}

func found(id, rest string, matched int, steps ...string) string {
	return fmt.Sprintf(`{"traceID":"%s",%s"spanSets":[{"matched":%d,"spans":[%s]}]}`, id, rest, matched, strings.Join(steps, ","))
}

// unit:trace-search: what a search answers of each trace.
func TestTraceSearch(t *testing.T) {
	const id = "4bf92f3577b34da6a3ce929d0e0e47"
	at := func(s string) string {
		return `"rootServiceName":"x","rootTraceName":"GET","startTimeUnixNano":"` + s + `",`
	}
	body := `{"metrics":{"completedJobs":1,"totalJobs":1},"traces":[` + strings.Join([]string{
		found(id+"01", at("3")+`"durationMs":11,`, 2, step("113198", "unset"), step("11154760", "ok")),
		found("ABC", at("5")+`"durationMs":11,`, 3, step("5", "unset"), step("6", "error")),
		found(id+"03", `"startTimeUnixNano":"4","durationMs":0,`, 2, step("7", "unset")),
		found(id+"04", at("2")+`"durationMs":2,`, 1, step("7", "")),
		found(id+"06", at("0")+`"durationMs":2,`, 1, strings.Replace(step("7", "error"), `"attributes":[`, `"attributes":[{"key":"status","value":{"stringValue":"error"}},`, 1)),
		found(id+"07", at("0")+`"durationMs":2,`, 1, step("7", "200")),
		found(id+"05", at("1")+`"durationMs":2,`, 1, strings.Replace(step("7", "ok"), `"attributes":[`, `"attributes":[{"key":"status","value":{"stringValue":"error"}},`, 1)),
	}, ",") + `]}`
	r, err := search(t, body, 7)
	if err != nil {
		t.Fatal(err)
	}
	want := []TraceSummary{ // the most recent first
		{"00000000000000000000000000000abc", "GET", 5, 11_000_000, 3, FailedYes, 0, 0}, // one that wasn't answered may have failed, too
		{id + "03", "", 4, 7, 2, FailedUnknown, 0, 0},                                  // one of two wasn't answered
		{id + "01", "GET", 3, 11_154_760, 2, FailedNo, 0, 0},                           // the longest step says more than the milliseconds
		{id + "04", "GET", 2, 2_000_000, 1, FailedUnknown, 0, 0},                       // no status
		{id + "05", "GET", 1, 2_000_000, 1, FailedUnknown, 0, 0},                       // two that don't agree
		{id + "06", "GET", 0, 2_000_000, 1, FailedYes, 0, 0},                           // twice the same
		{id + "07", "GET", 0, 2_000_000, 1, FailedUnknown, 0, 0},                       // no status that there is
	}
	for i, x := range r.Traces { // where a step that was found stands
		if x.FoundNs != 1767268800000000000 || x.FoundFor == 0 {
			t.Errorf("trace %d: a step at %d for %d", i, x.FoundNs, x.FoundFor)
		}
		r.Traces[i].FoundNs, r.Traces[i].FoundFor = 0, 0
	}
	if !slices.Equal(r.Traces, want) {
		t.Errorf("traces %+v\nwant   %+v", r.Traces, want)
	}
	if c := r.Completeness; c.Truncated || len(c.Warnings) != 0 || len(c.Infos) != 0 || c.QueryID != "q-1" {
		t.Errorf("completeness %+v", c)
	}
	// One more than was asked for: there are more, and the source's last is left out.
	if r, err = search(t, body, 6); err != nil || len(r.Traces) != 6 || !r.Completeness.Truncated || !slices.Equal(r.Completeness.Infos, []string{moreTraces}) {
		t.Errorf("6 of 7: %+v %v", r, err)
	}
	if r, err = search(t, `{"traces":[],"metrics":{"totalJobs":2,"completedJobs":1}}`, 5); err != nil || !r.Completeness.Truncated || !slices.Equal(r.Completeness.Warnings, []string{jobsCut}) {
		t.Errorf("a search that stopped: %+v %v", r, err)
	}
	// Unless the query asked for the status, what is called so is something else.
	u := newUpstream(t, answer(200, `{"traces":[`+found("a", "", 1, step("7", "error"))+`]}`))
	if r, err = New(Options{}).TraceSearch(ctxWithin(t, 10*time.Second), rcFor(testBinding(u.URL)), TraceSearchQuery{Query: "{ }", StartNs: 1, EndNs: 2, Limit: 1}); err != nil || r.Traces[0].Failed != FailedUnknown {
		t.Errorf("a status that wasn't asked for: %+v %v", r, err)
	}
	for name, bad := range map[string]string{
		"33 digits": `{"traces":[{"traceID":"` + strings.Repeat("a", 33) + `"}]}`, "no hex": `{"traces":[{"traceID":"xyz"}]}`,
		"empty id": `{"traces":[{"traceID":""}]}`, "no id": `{"traces":[{"rootTraceName":"a"}]}`, "an object": `{"traces":{}}`,
		"a word as time": `{"traces":[{"traceID":"a","startTimeUnixNano":"soon"}]}`, "a list": `[]`, "more behind it": `{"traces":[]} {}`,
	} {
		if _, err := search(t, bad, 5); kindOf(err) != KindProtocol {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func numbers(t *testing.T, body string, q TraceMetricsQuery, lim Limits) ([]*TraceSeries, Completeness, error) {
	t.Helper()
	u := newUpstream(t, answer(200, body, "X-Pulsus-Query-Id", "q-1"))
	q.Query = "{ } | rate()"
	if q.Grid == (Grid{}) {
		q.Grid = traceGrid()
	}
	return New(Options{Limits: lim}).TraceMetricsRange(ctxWithin(t, 10*time.Second), rcFor(testBinding(u.URL)), q)
}

func shown(ss []*TraceSeries) string {
	var out []string
	for _, s := range ss {
		var v []string
		for i, x := range s.Values {
			if v = append(v, fmt.Sprint(x)); !s.Present[i] {
				v[i] = "-"
			}
		}
		out = append(out, fmt.Sprintf("%v %v %s", s.Labels, s.Types, strings.Join(v, " ")))
	}
	return strings.Join(out, "\n")
}

// unit:trace-numbers: series with the types of their labels. A slice of time without steps has no quantile, but a
// count of 0; the source leaves the value out for both (asked on 2026-12-31).
func TestTraceMetrics(t *testing.T) {
	const samples = `"samples":[{"timestampMs":"1767268800000","value":0.013580244},{"timestampMs":"1767268860000"},{"timestampMs":"1767268920000","value":"NaN"}],"exemplars":[{"x":1}]`
	body := `{"series":[` +
		`{"labels":[{"key":"span.n","value":{"stringValue":"1"}},{"key":"kind","value":{"stringValue":"server"}}],` + samples + `},` +
		`{"labels":[{"key":"span.n","value":{"intValue":"1"}},{"key":"kind","value":{"stringValue":"server"}}],` + samples + `},` +
		`{"labels":[{"key":"p","value":{"doubleValue":0.5}},{"key":"ok","value":{"boolValue":true}}],"samples":[]}],"metrics":{"completedJobs":1,"totalJobs":1}}`
	ss, c, err := numbers(t, body, TraceMetricsQuery{OfSteps: true}, Limits{})
	if err != nil {
		t.Fatal(err)
	}
	if got := shown(ss); got != `[{kind server} {span.n 1}] [keyword string] 0.013580244 - NaN -
[{kind server} {span.n 1}] [keyword int] 0.013580244 - NaN -
[{ok true} {p 0.5}] [bool float] - - - -` {
		t.Errorf("quantiles:\n%s", got)
	}
	if ss[0].Key == ss[1].Key {
		t.Error("the text 1 and the number 1 have one key")
	}
	if c.Truncated || c.NewestSampleMs != 1767268920000 || c.QueryID != "q-1" {
		t.Errorf("completeness %+v", c)
	}
	ss, _, err = numbers(t, body, TraceMetricsQuery{}, Limits{})
	if err != nil || !strings.HasPrefix(shown(ss), "[{kind server} {span.n 1}] [keyword string] 0.013580244 0 NaN -\n") {
		t.Errorf("counts: %v\n%s", err, shown(ss))
	}
	// Zeros to the end aren't news.
	_, c, _ = numbers(t, `{"series":[{"labels":[],"samples":[{"timestampMs":"1767268800000","value":2},{"timestampMs":"1767268980000"}]}]}`, TraceMetricsQuery{}, Limits{})
	if c.NewestSampleMs != 1767268800000 {
		t.Errorf("the newest number is at %d", c.NewestSampleMs)
	}
	for name, bad := range map[string]string{
		"off the grid":  `{"timestampMs":"1767268801000","value":1}`,
		"before it":     `{"timestampMs":"1767268740000","value":1}`,
		"twice":         `{"timestampMs":"1767268800000","value":1},{"timestampMs":"1767268800000","value":1}`,
		"a word":        `{"timestampMs":"1767268800000","value":"one"}`,
		"without time":  `{"value":1}`,
		"a list, value": `{"timestampMs":"1767268800000","value":[1]}`,
	} {
		if _, _, err := numbers(t, `{"series":[{"labels":[],"samples":[`+bad+`]}]}`, TraceMetricsQuery{}, Limits{}); kindOf(err) != KindProtocol {
			t.Errorf("%s: %v", name, err)
		}
	}
	// A label that no query can name leaves its series out, not the others.
	ss, c, err = numbers(t, `{"series":[{"labels":[{"key":"a","value":{"arrayValue":{}}}],"samples":[{"timestampMs":"1767268800000","value":1}]},{"labels":[{"key":"a","value":{"intValue":"1"}}]}]}`, TraceMetricsQuery{}, Limits{})
	if err != nil || shown(ss) != "[{a 1}] [int] - - - -" || !c.Truncated || !slices.Equal(c.Warnings, []string{seriesLeft}) {
		t.Errorf("a list as a label: %s %+v %v", shown(ss), c, err)
	}
	// A number as a label can be put into a query.
	ss, _, err = numbers(t, `{"series":[{"labels":[{"key":"a","value":{"doubleValue":1500000}},{"key":"b","value":{"doubleValue":0.00002}}]}]}`, TraceMetricsQuery{}, Limits{})
	if err != nil || shown(ss) != "[{a 1500000} {b 0.00002}] [float float] - - - -" {
		t.Errorf("large and small numbers: %s %v", shown(ss), err)
	}
}

// The source may leave out a value that is 0 as it does one that isn't there. So for a measure that may well be 0 the
// answer says that it doesn't know; a 0 that is written is a 0.
func TestTraceMetricsZero(t *testing.T) {
	const missing, zero = `{"series":[{"labels":[],"samples":[{"timestampMs":"1767268800000","value":3},{"timestampMs":"1767268860000"}]}]}`,
		`{"series":[{"labels":[],"samples":[{"timestampMs":"1767268800000","value":0},{"timestampMs":"1767268860000","value":2}]}]}`
	for _, x := range []struct {
		name, body, want string
		q                TraceMetricsQuery
		says             bool
	}{
		{"a measure without a value", missing, "3 - - -", TraceMetricsQuery{OfSteps: true}, true},
		{"a measure of 0", zero, "0 2 - -", TraceMetricsQuery{OfSteps: true}, false},
		{"a duration", missing, "3 - - -", TraceMetricsQuery{OfSteps: true, Time: true}, false},
		{"a count", missing, "3 0 - -", TraceMetricsQuery{}, false},
	} {
		ss, c, err := numbers(t, x.body, x.q, Limits{})
		if err != nil || shown(ss) != "[] [] "+x.want || slices.Equal(c.Infos, []string{noValueInfo}) != x.says || !x.says && len(c.Infos) != 0 || c.Truncated {
			t.Errorf("%s: %s %+v %v", x.name, shown(ss), c, err)
		}
	}
}

// What is held of an answer has a limit, and the rest isn't read: the source stops, as its reader has gone.
func TestTraceMetricsCut(t *testing.T) {
	gone := make(chan bool, 1)
	u := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		one := `{"labels":[{"key":"a","value":{"stringValue":"x"}}],"samples":[{"timestampMs":"1767268800000","value":1}]}`
		_, _ = io.WriteString(w, `{"series":[`+one)
		for range 1_000_000 {
			if _, err := io.WriteString(w, `,`+one); err != nil || r.Context().Err() != nil {
				gone <- true
				return
			}
		}
		gone <- false
	}))
	defer u.Close()
	c := New(Options{TenantConcurrency: 1, Limits: Limits{MaxPoints: 11}})
	q := TraceMetricsQuery{Query: "{ } | rate() by (.a)", Grid: traceGrid()}
	for range 2 { // the place is free again
		ss, comp, err := c.TraceMetricsRange(ctxWithin(t, 10*time.Second), rcFor(testBinding(u.URL)), q)
		if err != nil || len(ss) != 2 || !comp.Truncated || !slices.Equal(comp.Warnings, []string{"pulsus-dash: response truncated at 11 points"}) {
			t.Fatalf("%d series, %+v, %v", len(ss), comp, err)
		}
		if !<-gone {
			t.Error("the whole answer was read")
		}
	}
	if MaxTracePoints >= DefaultLimits.MaxPoints {
		t.Error("an answer that is held whole has the limit of one that isn't")
	}
}

// A body over its limit is too broad, not a fault of the source.
func TestTraceBodyLimit(t *testing.T) {
	u := newUpstream(t, answer(200, `{"traces":[],"x":"`+strings.Repeat("x", 5000)+`"}`))
	c := New(Options{Limits: Limits{DataBody: 1000, MetaBody: 1000}})
	for _, cl := range traceCalls() {
		if err := cl.run(ctxWithin(t, 10*time.Second), c, rcFor(testBinding(u.URL))); kindOf(err) != KindTooBroad {
			t.Errorf("%s: %v", cl.name, err)
		}
	}
}

// The source answers 500 to a query with by and topk that nothing matches; only that text, for such a query, is an empty answer.
func TestTraceNoSeries(t *testing.T) {
	const fault = "clickhouse: decode: a series of 0 key values for 2 keys"
	for _, x := range []struct {
		name   string
		status int
		text   string
		ranked bool
		empty  bool
	}{
		{"the fault", 500, fault, true, true},
		{"for one key", 500, "clickhouse: decode: a series of 0 key values for 1 key\n", true, true},
		{"without by or topk", 500, fault, false, false},
		{"another status", 502, fault, true, false},
		{"another text", 500, "clickhouse: decode: a series of 1 key values for 2 keys", true, false},
		{"more text", 500, "x: " + fault, true, false},
	} {
		u := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("X-Pulsus-Query-Id", "q-9")
			w.WriteHeader(x.status)
			_, _ = io.WriteString(w, x.text)
		})
		c := New(Options{TenantConcurrency: 1})
		for range 2 {
			ss, comp, err := c.TraceMetricsRange(ctxWithin(t, 10*time.Second), rcFor(testBinding(u.URL)), TraceMetricsQuery{Query: "{ }", Grid: traceGrid(), Ranked: x.ranked})
			if x.empty && (err != nil || ss == nil || len(ss) != 0 || comp.Truncated || comp.QueryID != "q-9" || comp.ReadCacheThroughMs != -1) {
				t.Errorf("%s: %v %+v %v", x.name, ss, comp, err)
			}
			if !x.empty && (kindOf(err) != KindProtocol || strings.Contains(err.Error(), "clickhouse")) {
				t.Errorf("%s: %v", x.name, err)
			}
		}
	}
}

// unit:trace-tags: attributes with their scopes, and values with their types.
func TestTraceTagsAndValues(t *testing.T) {
	ctx := ctxWithin(t, 10*time.Second)
	long := strings.Repeat("k", maxTagKey+1)
	tags := func(body string, lim Limits) *TraceTagsResult {
		t.Helper()
		u := newUpstream(t, answer(200, body))
		r, err := New(Options{Limits: lim}).TraceTags(ctx, rcFor(testBinding(u.URL)), "", func(s string) bool { return s != "link" })
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	const three = `{"scopes":[{"name":"link","tags":["x","y"]},{"tags":["a","b"],"name":"span"},{"name":"event","tags":["c"]}],"truncated":false}`
	r := tags(three, Limits{})
	if !slices.Equal(r.Tags, []TraceTag{{"span", "a"}, {"span", "b"}, {"event", "c"}}) || r.Completeness.Truncated {
		t.Errorf("tags %+v", r)
	}
	if r = tags(three, Limits{MaxValues: 2}); len(r.Tags) != 2 || !r.Completeness.Truncated {
		t.Errorf("two of three: %+v", r)
	}
	if r = tags(`{"scopes":[{"name":"span","tags":["`+long+`","a"]}]}`, Limits{}); len(r.Tags) != 1 || !r.Completeness.Truncated || !slices.Equal(r.Completeness.Warnings, []string{tagsLeft}) {
		t.Errorf("a long name: %+v", r)
	}
	if r = tags(`{"scopes":[],"truncated":true}`, Limits{}); !r.Completeness.Truncated {
		t.Error("the source's own cut isn't told")
	}

	values := func(body string, q TraceValuesQuery) *TraceValuesResult {
		t.Helper()
		u := newUpstream(t, answer(200, body))
		r, err := New(Options{}).TraceTagValues(ctx, rcFor(testBinding(u.URL)), q)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	const typed = `{"tagValues":[{"type":"int","value":"1"},{"type":"string","value":"1"},{"type":"bool","value":true},{"type":"double","value":0.5},{"type":"duration","value":"5ms"},{"type":"string"}],"truncated":false}`
	v := values(typed, TraceValuesQuery{Tag: "span.n", Limit: 10})
	if !slices.Equal(v.Values, []TraceValue{{"int", "1"}, {"string", "1"}, {"bool", "true"}, {"float", "0.5"}, {"duration", "5ms"}, {"string", ""}}) || v.Completeness.Truncated {
		t.Errorf("values %+v", v)
	}
	if v = values(typed, TraceValuesQuery{Tag: "span.n", Limit: 2}); len(v.Values) != 2 || !v.Completeness.Truncated {
		t.Errorf("two of six: %+v", v)
	}
	if v = values(`{"tagValues":[{"type":"string","value":"error"}]}`, TraceValuesQuery{Tag: "status", Keyword: true, Limit: 2}); v.Values[0].Type != "keyword" {
		t.Errorf("a status: %+v", v)
	}
	// Cut, a value would find nothing; so it is left out, and that is said.
	v = values(`{"tagValues":[{"type":"string","value":"`+strings.Repeat("v", maxDataString+1)+`"},{"type":"array","value":"[1]"},{"type":"int","value":"2"}]}`, TraceValuesQuery{Tag: "span.n", Limit: 9})
	if !slices.Equal(v.Values, []TraceValue{{"int", "2"}}) || !v.Completeness.Truncated || !slices.Equal(v.Completeness.Warnings, []string{valuesLeft}) {
		t.Errorf("what can't be named: %+v", v)
	}
}

// The log has no text of a query, no value and no address.
func TestTraceLog(t *testing.T) {
	logs := &logBuffer{}
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.Form.Get("q"), "rate") {
			http.Error(w, "secret-text at byte 3", 400)
			return
		}
		anySource(w, r)
	})
	c := New(Options{Logger: logs.logger()})
	for _, cl := range traceCalls() {
		_ = cl.run(ctxWithin(t, 10*time.Second), c, rcFor(testBinding(u.URL)))
	}
	text := logs.String()
	if n := strings.Count(text, `"route":"traces_`); n != len(traceCalls()) {
		t.Errorf("%d records", n)
	}
	for _, s := range []string{"secret-text", `.a = `, "span.a", strings.TrimPrefix(u.URL, "http://")} {
		if strings.Contains(text, s) {
			t.Errorf("the log has %q: %s", s, text)
		}
	}
}
