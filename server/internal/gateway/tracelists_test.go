package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
)

// What the six lists of traces share (T06-031, T07-039): what is refused, whose data it is, errors, places and ends.

const (
	listFrom = int64(1767268800000) // 2026-01-01 12:00
	listTo   = int64(1767272400000)
	byPlace  = `{"scope":"resource","key":"service.name"}`
	slowOnes = `"selection":{"from":1767268800000,"to":1767272400000,"min_ns":1000000000,"max_ns":10000000000}`
)

func listPath(route, tenant string) string {
	return "/api/dash/v1/traces/" + route + "?tenant=" + tenant
}

func listBody(query, extra string) string {
	q, _ := json.Marshal(query)
	return fmt.Sprintf(`{"query":%s,"from":%d,"to":%d%s}`, q, listFrom, listTo, extra)
}

func heldBody(split string, ids ...string) string {
	b, _ := json.Marshal(ids)
	return fmt.Sprintf(`{"trace_ids":%s,"from":%d,"to":%d,"split":%s}`, b, listFrom, listTo, split)
}

// listRoutes is a request of each route, about an attribute and a value that nothing else has.
var listRoutes = map[string]string{
	"splits":     listBody(`{ .a = "private-value" }`, `,"timeout_ms":300`),
	"groups":     listBody(`{ .a = "private-value" }`, `,"timeout_ms":300,"by":[{"scope":"span","key":"private.key"}],"usual":true,"points":4`),
	"compare":    listBody(`{ .a = "private-value" }`, `,"timeout_ms":300,"of":"requests",`+slowOnes),
	"held":       strings.TrimSuffix(heldBody(`{"scope":"span","key":"private.key"}`, "0af7651916cd43dd8448eb211c80319c"), "}") + `,"timeout_ms":300}`,
	"held/range": slicedBody(`{ .a = "private-value" }`, longAgo, longAgo+3_600_000, 6, `,"timeout_ms":300`),
	"calls":      listBody(`{ .a = "private-value" }`, `,"timeout_ms":300,"traces":100,"split":{"scope":"span","key":"private.key"},"outside":{"scope":"span","key":"private.name"}`),
}

// longAgo is a time that is over for every clock of these tests.
var longAgo = goldenNow.UnixMilli()/3_600_000*3_600_000 - 24*3_600_000

// ofList is a 200 answer of a route, held against the API's schema.
func ofList[T any](t *testing.T, h http.Handler, route, body string) T {
	t.Helper()
	return getJSON[T](t, postJSON(h, listPath(route, "demo"), body))
}

func attributeOf(t *testing.T, at api.TraceAttribute) string {
	t.Helper()
	b, _ := json.Marshal(at)
	var in attributeIn
	if err := json.Unmarshal(b, &in); err != nil {
		t.Fatal(err)
	}
	a, e := in.read("", false)
	if e != nil {
		t.Fatalf("%s: %+v", b, e)
	}
	return a.Text()
}

// proxied is the made-up source with something before it; next answers as the source would.
func proxied(t *testing.T, before func(w http.ResponseWriter, r *http.Request, next http.Handler)) *logUpstream {
	t.Helper()
	fake := pulsusfake.New(nil, pulsusfake.Options{Traces: true})
	return newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) { before(w, r, fake) })
}

func isWhole(path string) bool { return strings.Contains(path, "/v1/trace/") }
func byIDs(q string) bool      { return strings.HasPrefix(q, "{ trace:id") }

func series(value any, labels ...string) string {
	return fmt.Sprintf(`{"labels":[%s],"value":%v}`, strings.Join(labels, ","), value)
}

func lbl(key, typ string, v any) string {
	b, _ := json.Marshal(v)
	return fmt.Sprintf(`{"key":%q,"value":{%q:%s}}`, key, typ, b)
}

// What is refused before anything is asked.
func TestTraceListsRefused(t *testing.T) {
	fake, h := madeUp(t)
	by, sel := `,"by":[`+byPlace+`]`, `,"of":"requests",`+slowOnes
	typical, long := tracegen.ID("typical"), strings.Repeat("é", 512)
	for _, c := range []struct {
		name, route, body string
		status            int
		pointer, key      string
	}{
		{"no query", "splits", `{"from":1,"to":2}`, 400, "/query", "field.required"},
		{"no time", "splits", `{"query":"{ }"}`, 400, "/from", "field.required"},
		{"a time that ends before", "splits", `{"query":"{ }","from":3,"to":2}`, 400, "/to", "field.range"},
		{"a timeout over 20 s", "splits", listBody("{ }", `,"timeout_ms":20001`), 400, "/timeout_ms", "field.range"},
		{"by hand", "splits", listBody("{ } >> { }", ""), 400, "/query", "traces.by_hand"},
		{"a pipeline", "splits", listBody("{ } | count() > 2", ""), 400, "/query", "traces.by_hand"},
		{"another member", "splits", listBody("{ }", `,"by":[]`), 400, "/by", "field.unknown"},
		{"two steps", "groups", listBody("{ } && { }", by), 400, "/query", "traces.two_steps"},
		{"by hand", "groups", listBody("{ } > { }", by), 400, "/query", "traces.by_hand"},
		{"no by", "groups", listBody("{ }", ""), 400, "/by", "field.range"},
		{"four", "groups", listBody("{ }", `,"by":[{"intrinsic":"name"},{"intrinsic":"kind"},{"intrinsic":"status"},`+byPlace+`]`), 400, "/by", "field.range"},
		{"twice", "groups", listBody("{ }", `,"by":[`+byPlace+`,`+byPlace+`]`), 400, "/by/1", "field.unique"},
		{"no such intrinsic", "groups", listBody("{ }", `,"by":[{"intrinsic":"duration"}]`), 400, "/by/0/intrinsic", "field.range"},
		{"no such scope", "groups", listBody("{ }", `,"by":[{"scope":"link","key":"a"}]`), 400, "/by/0/scope", "field.range"},
		{"no key", "groups", listBody("{ }", `,"by":[{"scope":"span","key":""}]`), 400, "/by/0/key", "field.range"},
		{"both", "groups", listBody("{ }", `,"by":[{"scope":"span","key":"a","intrinsic":"name"}]`), 400, "/by/0", "field.type"},
		{"49 points", "groups", listBody("{ }", by+`,"points":49`), 400, "/points", "field.range"},
		{"very long keys", "groups", listBody("{ }", `,"by":[{"scope":"span","key":"`+long+`"},{"scope":"resource","key":"`+long+`"},{"scope":"event","key":"`+long+`"}]`), 413, "/query", "query.sent_too_large"},
		{"two steps", "compare", listBody("{ } && { }", sel), 400, "/query", "traces.two_steps"},
		{"no selection", "compare", listBody("{ }", `,"of":"steps"`), 400, "/selection", "field.required"},
		{"of what", "compare", listBody("{ }", `,"of":"spans",`+slowOnes), 400, "/of", "field.range"},
		{"a selection outside", "compare", listBody("{ }", `,"of":"steps","selection":{"from":1,"to":1767272400000,"min_ns":0,"max_ns":1}`), 400, "/selection/from", "field.range"},
		{"an empty one", "compare", listBody("{ }", `,"of":"steps","selection":{"from":1767268800000,"to":1767272400000,"min_ns":5,"max_ns":5}`), 400, "/selection/max_ns", "field.range"},
		{"no ids", "held", `{"from":1,"to":2,"split":` + byPlace + `}`, 400, "/trace_ids", "field.required"},
		{"51 ids", "held", heldBody(byPlace, slices.Repeat([]string{typical}, 51)...), 400, "/trace_ids", "field.range"},
		{"a wrong id", "held", heldBody(byPlace, typical, `x" || true || "`), 400, "/trace_ids/1", "field.pattern"},
		{"capitals", "held", heldBody(byPlace, strings.ToUpper(tracegen.ID("typical"))), 400, "/trace_ids/0", "field.pattern"},
		{"two steps", "held/range", listBody("{ } && { }", `,"slices":6,"split":`+byPlace), 400, "/query", "traces.two_steps"},
		{"by hand", "held/range", listBody("{ } >> { }", `,"slices":6,"split":`+byPlace), 400, "/query", "traces.by_hand"},
		{"no split", "held/range", listBody("{ }", `,"slices":6`), 400, "/split", "field.required"},
		{"no slices", "held/range", listBody("{ }", `,"split":`+byPlace), 400, "/slices", "field.required"},
		{"49 slices", "held/range", listBody("{ }", `,"slices":49,"split":`+byPlace), 400, "/slices", "field.range"},
		{"none", "held/range", listBody("{ }", `,"slices":0,"split":`+byPlace), 400, "/slices", "field.range"},
		{"two steps", "calls", listBody("{ } && { }", `,"traces":6,"split":`+byPlace), 400, "/query", "traces.two_steps"},
		{"by hand", "calls", listBody("{ } ~ { }", `,"traces":6,"split":`+byPlace), 400, "/query", "traces.by_hand"},
		{"no split", "calls", listBody("{ }", `,"traces":6`), 400, "/split", "field.required"},
		{"no traces", "calls", listBody("{ }", `,"split":`+byPlace), 400, "/traces", "field.required"},
		{"1,001 traces", "calls", listBody("{ }", `,"traces":1001,"split":`+byPlace), 400, "/traces", "field.range"},
		{"by an event's", "calls", listBody("{ }", `,"traces":6,"split":{"scope":"event","key":"a"}`), 400, "/split/scope", "traces.no_split"},
		{"a name of a resource", "calls", callsBody("{ }", `,"outside":{"scope":"resource","key":"a"}`), 400, "/outside/scope", "field.range"},
		{"a name with the key of the split", "calls", callsBody("{ }", `,"outside":{"scope":"span","key":"service.name"}`), 400, "/outside/key", "field.unique"},
		{"by an event's", "held", heldBody(`{"scope":"event","key":"a"}`, typical), 400, "/split/scope", "traces.no_split"},
	} {
		rec := postJSON(h, listPath(c.route, "demo"), c.body)
		wantError(t, c.route+", "+c.name, rec, c.status, "invalid", c.pointer, c.key)
		ofSchema(t, c.name, "ErrorEnvelope", rec, nil)
	}
	if n := len(fake.Requests()); n != 0 {
		t.Errorf("%d requests for what is refused", n)
	}
}

// The filters of a board are in every read about the query, those of the day before and of the lines included.
func TestTraceListsFiltered(t *testing.T) {
	fake, h := madeUp(t)
	filters := `,"filters":[{"name":"cloud.region","value":"eu-west"}]`
	groups := ofList[api.TraceGroupsResponse](t, h, "groups", listBody(`{ kind = client || kind = server }`, filters+`,"by":[{"scope":"resource","key":"cloud.region"}],"usual":true,"points":4`))
	if len(groups.Rows) != 1 || groups.Rows[0].Values[0].Value != "eu-west" {
		t.Errorf("%+v", groups.Rows)
	}
	compare := ofList[api.TraceCompareResponse](t, h, "compare", listBody(`{ nestedSetParent < 0 || true }`, filters+`,"of":"requests",`+slowOnes))
	if len(compare.Rows) == 0 {
		t.Error("nothing differs")
	}
	for _, r := range compare.Rows {
		if attributeOf(t, r.Attribute) == "resource.cloud.region" {
			t.Errorf("another region: %+v", r)
		}
	}
	ofList[api.TraceSplitsResponse](t, h, "splits", listBody(`{ kind = server } && { kind = client || true }`, filters))
	for _, query := range []string{`{ kind = server || true }`, `{ nestedSetParent < 0 && name =~ "GET.*" || name = "nothing" }`} {
		calls := ofList[api.TraceCallsResponse](t, h, "calls", callsBody(query, filters))
		if len(calls.Nodes) == 0 {
			t.Errorf("%s: nobody calls", query)
		}
	}
	ofList[api.TraceHeldRangeResponse](t, h, "held/range", slicedBody(`{ kind = server || true }`, longAgo, longAgo+3_600_000, 6, filters))
	asked := 0
	for _, r := range fake.Requests() {
		q := r.Form.Get("q")
		if q == "" || byIDs(q) {
			continue
		}
		asked++
		if q, _, _ = strings.Cut(q, "| compare"); strings.Count(q, "{") != strings.Count(q, `.cloud.region = "eu-west"`) {
			t.Errorf("without the filter: %s", q)
		}
	}
	if asked < 35 {
		t.Errorf("%d reads", asked)
	}
}

// A tenant sees its own traces alone, also when another one asked the same before, and a restricted scope sees nothing.
func TestTraceListsTenants(t *testing.T) {
	var mu sync.Mutex
	var got []string
	asked := func() []string { // since it was asked last
		mu.Lock()
		defer mu.Unlock()
		was := got
		got = nil
		return was
	}
	h, _ := guarded(t, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		got = append(got, r.Header.Get("X-Scope-OrgID"))
		mu.Unlock()
		writeJSONBody(w, `{}`)
	}, pulsusdb.Options{}, traceTimes{}, nil)
	for route, body := range listRoutes {
		for _, tenant := range []string{"a", "b"} {
			rec := postJSON(h, listPath(route, tenant), body)
			if of := slices.Compact(asked()); rec.Code != 200 || !slices.Equal(of, []string{"org-" + tenant}) {
				t.Errorf("%s of %s: %d, asked %q", route, tenant, rec.Code, of)
			}
		}
		wantError(t, route+" of nobody", postJSON(h, listPath(route, "nobody"), body), 404, "not_found", "-", "")
		if asked() != nil {
			t.Errorf("%s: asked for a tenant that isn't there", route)
		}
	}
	a := analysisServer("http://127.0.0.1:1", pulsusdb.Options{})
	for route, serve := range map[string]http.HandlerFunc{"splits": a.serveSplits, "groups": a.serveGroups, "compare": a.serveTraceCompare, "held": a.serveHeld, "held/range": a.serveHeldRange, "calls": a.serveCalls} {
		rc := &core.RequestCtx{Principal: core.LocalPrincipal, Scope: core.ScopedTenant()}
		w := httptest.NewRecorder()
		serve(w, httptest.NewRequest("POST", listPath(route, "demo"), strings.NewReader(listRoutes[route])).WithContext(context.WithValue(context.Background(), requestCtxKey{}, rc)))
		wantError(t, route+" in a restricted scope", w, 403, "scope_denied", "-", "")
	}
}

// Errors have the form of the other routes; neither they nor the log have a value, a key, an id or the source's address.
func TestTraceListsErrors(t *testing.T) {
	type said struct {
		status int
		text   string
	}
	var says atomic.Value // a read that nobody waits for any more may still be under way
	up := newLogUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		status, text := says.Load().(said).status, says.Load().(said).text
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Retry-After", "7")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(text))
	})
	h, logs := queryGateway(t, up.URL, pulsusdb.Options{Jitter: func() float64 { return 0 }})
	for _, c := range []struct {
		status    int
		text      string
		want      int
		code, say string
	}{
		{400, "bad thing", 400, "invalid", "bad thing"},
		{429, "slow down", 429, "budget_exhausted", "PulsusDB is rate limiting this tenant"},
		{500, "stranger's data", 502, "unavailable", "PulsusDB returned an unexpected response"},
		{504, "stranger's data", 504, "unavailable", "the query timed out"},
	} {
		says.Store(said{c.status, c.text})
		for route, body := range listRoutes {
			rec := postJSON(h, listPath(route, "demo"), strings.Replace(body, "300", "9000", 1))
			if e := wantError(t, fmt.Sprintf("%s, %d", route, c.status), rec, c.want, c.code, "-", ""); e.Error.Message != c.say {
				t.Errorf("%s, %d: %s", route, c.status, rec.Body.String())
			}
		}
	}
	for _, s := range []string{"private", "stranger", "bad thing", "0af7651916cd43dd", strings.TrimPrefix(up.URL, "http://")} {
		if strings.Contains(logs.String(), s) {
			t.Errorf("the log has %q", s)
		}
	}
}

// The place of a fault is one of the text as it was written.
func TestTraceListsErrorPosition(t *testing.T) {
	up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = fmt.Fprintf(w, "unknown thing at byte %d", strings.Index(r.Form.Get("q"), ".bad")) //nolint:gosec // a number
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	const query = `  { kind = server || .bad = "$v" } | rate()`
	want := strings.Index(query, ".bad")
	for route, extra := range map[string]string{"splits": "", "groups": `,"by":[` + byPlace + `]`, "compare": `,"of":"steps",` + slowOnes, "calls": `,"traces":100,"split":` + byPlace, "held/range": `,"slices":1,"split":` + byPlace} {
		body := listBody(query, extra+`,"vars":{"v":"a value"},"filters":[{"name":"env","value":"x"}]`)
		if route == "held/range" {
			body = strings.NewReplacer(fmt.Sprint(listFrom), fmt.Sprint(longAgo), fmt.Sprint(listTo), fmt.Sprint(longAgo+3_600_000)).Replace(body)
		}
		rec := postJSON(h, listPath(route, "demo"), body)
		e := wantError(t, route, rec, 400, "invalid", "-", "")
		if p, _ := e.Error.Hint["position"].(map[string]any); p["offset"] != float64(want) || e.Error.Message != "unknown thing at byte "+strconv.Itoa(want) {
			t.Errorf("%s: %s", route, rec.Body.String())
		}
	}
}

// counting is the made-up source with a wait in it; most is how many reads it ever had at once.
func countingSource(t *testing.T, wait time.Duration) (up *logUpstream, most *atomic.Int64) {
	var now atomic.Int64
	most = &atomic.Int64{}
	return proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		n := now.Add(1)
		defer now.Add(-1)
		for m := most.Load(); n > m && !most.CompareAndSwap(m, n); m = most.Load() {
		}
		time.Sleep(wait)
		next.ServeHTTP(w, r)
	}), most
}

// The lane with two people: each opens the find page and both finish; what both ask is read once.
func TestTraceListsLane(t *testing.T) {
	up, most := countingSource(t, 20*time.Millisecond)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	fine := []int{200, 200, 200, 200, 200, 200}
	view := func(query, id string) []int {
		var wg sync.WaitGroup
		codes := make([]int, 6)
		for i, c := range [][2]string{{"splits", listBody(query, "")}, {"groups", listBody(query, `,"by":[`+byPlace+`],"usual":true,"points":24`)},
			{"compare", listBody(query, `,"of":"requests",`+slowOnes)}, {"held", heldBody(byPlace, tracegen.ID("typical"), tracegen.ID(id))},
			{"calls", callsBody(query, "")}, {"held/range", slicedBody(query, longAgo, longAgo+3_600_000, 6, "")}} {
			wg.Go(func() { codes[i] = postJSON(h, listPath(c[0], "demo"), c[1]).Code })
		}
		wg.Wait()
		return codes
	}
	for _, same := range []bool{true, false} {
		most.Store(0)
		queries, ids := [2]string{`{ nestedSetParent < 0 }`, `{ nestedSetParent < 0 }`}, [2]string{"broken", "broken"}
		if !same {
			queries, ids = [2]string{`{ nestedSetParent < 0 && duration > 1ms }`, `{ nestedSetParent < 0 && duration > 2ms }`}, [2]string{"broken", "deep"}
		}
		up.reset()
		var wg sync.WaitGroup
		var codes [2][]int
		for i := range 2 {
			wg.Go(func() { codes[i] = view(queries[i], ids[i]) })
		}
		wg.Wait()
		if !slices.Equal(codes[0], fine) || !slices.Equal(codes[1], fine) || most.Load() > 4 {
			t.Errorf("same: %t: %v, %d reads at once", same, codes, most.Load())
		}
		n := map[string]int{}
		for _, r := range up.requests() {
			if q := r.Form.Get("q"); strings.Contains(q, "count_over_time") {
				n[q+r.Form.Get("start")]++
			}
		}
		for q, times := range n {
			if times != 1 {
				t.Errorf("same: %t: %q was read %d times", same, q, times)
			}
		}
	}
}

// One request has at most two reads at once, whatever it asks.
func TestTraceListsTwoAtOnce(t *testing.T) {
	for route, body := range map[string]string{"splits": listBody(`{ }`, ""), "groups": listBody(`{ }`, `,"by":[`+byPlace+`],"usual":true,"points":24`), "compare": listBody(`{ }`, `,"of":"steps",`+slowOnes),
		"held": heldBody(byPlace, tracegen.ID("deep"), tracegen.ID("broken"), tracegen.ID("typical")), "calls": callsBody(`{ }`, ""), "held/range": slicedBody(`{ }`, longAgo, longAgo+3_600_000, 24, "")} {
		up, most := countingSource(t, 20*time.Millisecond)
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		if rec := postJSON(h, listPath(route, "demo"), body); rec.Code != 200 || most.Load() != 2 {
			t.Errorf("%s: %d, %d at once", route, rec.Code, most.Load())
		}
	}
}

// When whoever asked has gone, the reads end and no more begin.
func TestTraceListsCancel(t *testing.T) {
	for route, body := range listRoutes {
		began, ended := make(chan struct{}, 50), make(chan struct{}, 50)
		up := newLogUpstream(t, func(_ http.ResponseWriter, r *http.Request) {
			began <- struct{}{}
			<-r.Context().Done()
			ended <- struct{}{}
		})
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		ctx, cancel := context.WithCancel(context.Background())
		done, rec := make(chan struct{}), httptest.NewRecorder()
		req := httptest.NewRequest("POST", listPath(route, "demo"), strings.NewReader(strings.Replace(body, "300", "20000", 1))).WithContext(ctx)
		go func() { h.ServeHTTP(rec, req); close(done) }()
		waitFor(t, began, route)
		cancel()
		waitFor(t, done, route)
		waitFor(t, ended, route)
		time.Sleep(50 * time.Millisecond)
		if n := len(up.requests()); rec.Body.Len() != 0 || n > 2 {
			t.Errorf("%s: %d reads; written: %s", route, n, rec.Body.String())
		}
	}
}

// A source that says nothing is waited for until the deadline, and then its places are free.
func TestTraceListsDeadline(t *testing.T) {
	var hang atomic.Bool
	up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if hang.Load() {
			<-r.Context().Done()
			return
		}
		writeJSONBody(w, `{}`)
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{TenantConcurrency: 4}) // one place for lists
	for route, body := range listRoutes {
		hang.Store(true)
		start := time.Now()
		wantError(t, route, postJSON(h, listPath(route, "demo"), body), 504, "unavailable", "-", "")
		if d := time.Since(start); d < 250*time.Millisecond || d > 5*time.Second {
			t.Errorf("%s: %v", route, d)
		}
		hang.Store(false)
		if rec := postJSON(h, listPath(route, "demo"), strings.Replace(body, "300", "9000", 1)); rec.Code != 200 {
			t.Errorf("%s afterwards: %d %s", route, rec.Code, rec.Body.String())
		}
	}
}

// A key can't leave its quotes.
func TestTraceListsHostile(t *testing.T) {
	fake, h := madeUp(t)
	key, _ := json.Marshal("a\"b\\c}) || { true\n$v`")
	at := `{"scope":"span","key":` + string(key) + `}`
	for route, body := range map[string]string{"groups": listBody(`{ .x = "a\"} && {b" }`, `,"by":[`+at+`]`), "held": heldBody(at, tracegen.ID("typical")),
		"calls": listBody(firstSteps, `,"traces":10,"split":`+at+`,"outside":{"scope":"span","key":"a\"}x"}`), "held/range": strings.Replace(slicedBody(firstSteps, longAgo, longAgo+3_600_000, 1, ""), byPlace, at, 1)} {
		if rec := postJSON(h, listPath(route, "demo"), body); rec.Code != 200 {
			t.Errorf("%s: %d %s", route, rec.Code, rec.Body.String())
		}
	}
	for _, r := range fake.Requests() {
		q := r.Form.Get("q")
		if q == firstSteps || strings.Trim(q, "{ }") == "" || byIDs(q) && strings.Contains(q, "| compare(") { // these have no attribute
			continue
		}
		if _, rest, ok := strings.Cut(q, `span."a`); !ok || strings.Contains(q, "\n") || strings.HasPrefix(rest, `"`) {
			t.Errorf("asked %s", q)
		}
	}
}

// altered is the made-up source, whose answers to the questions that are meant go through change first.
func altered(t *testing.T, meant func(r *http.Request) bool, change func(body map[string]any)) *logUpstream {
	t.Helper()
	return proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if isWhole(r.URL.Path) || !meant(r) {
			next.ServeHTTP(w, r)
			return
		}
		rec := httptest.NewRecorder()
		next.ServeHTTP(rec, r)
		var body map[string]any
		d := json.NewDecoder(rec.Body)
		d.UseNumber()
		if err := d.Decode(&body); err != nil {
			t.Errorf("the made-up source: %v", err)
		}
		change(body)
		b, _ := json.Marshal(body)
		writeJSONBody(w, string(b))
	})
}

// stop makes an answer one that the source stopped early.
func stop(body map[string]any) {
	body["metrics"] = map[string]any{"completedJobs": 1, "totalJobs": 3}
}

// eachFound calls f with each trace of a search and the one set of its steps.
func eachFound(body map[string]any, f func(trace, set map[string]any)) {
	found, _ := body["traces"].([]any)
	for _, x := range found {
		tr := x.(map[string]any)
		f(tr, tr["spanSets"].([]any)[0].(map[string]any))
	}
}

// saidBy is what a source answers.
func saidBy(source http.HandlerFunc, r *http.Request) string {
	rec := httptest.NewRecorder()
	source(rec, r)
	return rec.Body.String()
}

func asks(what string) func(r *http.Request) bool {
	return func(r *http.Request) bool { return strings.Contains(r.Form.Get("q"), what) }
}

// Whichever of its reads the source stopped early, no list is shown as complete, and what would be wrong then isn't there.
func TestTraceListsStopped(t *testing.T) {
	groups := listBody(`{ }`, `,"by":[`+byPlace+`],"usual":true,"points":4`)
	compare := listBody(firstSteps, `,"of":"requests",`+slowOnes)
	now := func(r *http.Request) bool {
		ns, _ := strconv.ParseInt(r.Form.Get("start"), 10, 64)
		return ns >= listFrom*1e6
	}
	isRange := func(r *http.Request) bool { return strings.HasSuffix(r.URL.Path, "/query_range") }
	for _, c := range []struct {
		name, route, body string
		meant             func(r *http.Request) bool
		usual, line       bool // of groups: whether the day before and the lines are there
	}{
		{"the search", "splits", listBody(firstSteps, ""), isSearch, false, false},
		{"the steps", "splits", listBody(firstSteps, ""), asks("{ trace:id"), false, false},
		{"the counts", "groups", groups, func(r *http.Request) bool { return asks("count_over_time")(r) && now(r) && !isRange(r) }, false, true},
		{"the percentiles", "groups", groups, func(r *http.Request) bool { return asks("quantile")(r) && now(r) }, false, true},
		{"the day before", "groups", groups, func(r *http.Request) bool { return !now(r) }, false, true},
		{"the lines", "groups", groups, isRange, true, false},
		{"the candidates", "compare", compare, asks("}, 10, "), false, false},
		{"the totals", "compare", compare, asks("}, 1, "), false, false},
		{"the sample", "compare", compare, isSearch, false, false},
		{"the steps", "compare", compare, asks("{ trace:id"), false, false},
		{"the steps", "held", heldBody(byPlace, tracegen.ID("typical")), asks("{ trace:id"), false, false},
	} {
		up := altered(t, c.meant, stop)
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		rec := postJSON(h, listPath(c.route, "demo"), c.body)
		var said struct{ Completeness api.Completeness }
		if err := json.Unmarshal(rec.Body.Bytes(), &said); err != nil || rec.Code != 200 {
			t.Fatalf("%s, %s: %d %s", c.route, c.name, rec.Code, rec.Body.String())
		}
		if x := said.Completeness; !x.Truncated || !slices.ContainsFunc(x.Warnings, func(s string) bool { return strings.Contains(s, "stopped early") }) {
			t.Errorf("%s, %s: shown as complete: %+v", c.route, c.name, x)
		}
		switch c.route {
		case "splits":
			before := len(up.requests())
			if postJSON(h, listPath(c.route, "demo"), c.body); len(up.requests()) == before {
				t.Errorf("splits, %s: the part is kept", c.name)
			}
		case "groups":
			for _, r := range getJSON[api.TraceGroupsResponse](t, rec).Rows {
				if (r.Usual != nil) != c.usual || (r.Line != nil) != c.line {
					t.Errorf("groups, %s: a day before: %t, a line: %t", c.name, r.Usual != nil, r.Line != nil)
				}
			}
		}
	}
}

// Who held a trace of which the source gave a part without saying how much is missing: worked out from the whole trace, or "about".
func TestTraceHeldStopped(t *testing.T) {
	part := altered(t, asks("{ trace:id"), func(body map[string]any) {
		stop(body)
		eachFound(body, func(_, set map[string]any) { set["matched"], set["spans"] = 30, set["spans"].([]any)[:30] })
	})
	h, _ := queryGateway(t, part.URL, pulsusdb.Options{})
	x := ofList[api.TraceHeldResponse](t, h, "held", heldBody(byPlace, tracegen.ID("typical")))
	if want, _ := pathOf(t, "typical"); len(x.Traces) != 1 || x.Traces[0].About || x.Traces[0].Errors != 12 || x.Traces[0].Most.Value.Value != "made-up-fraud" || !slices.Equal(stripOf(t, x.Traces[0]), want) {
		t.Errorf("read whole: %+v", x.Traces)
	}
	a := analysisServer(part.URL, pulsusdb.Options{})
	a.wholeIn = time.Nanosecond // no trace can be read whole
	x = getJSON[api.TraceHeldResponse](t, a.ask(context.Background(), a.serveHeld, listPath("held", "demo"), heldBody(byPlace, tracegen.ID("typical"), strings.Repeat("a", 32))))
	if len(x.Traces) != 1 || !x.Traces[0].About {
		t.Errorf("not read whole: %+v", x.Traces)
	}
	if slices.ContainsFunc(x.Completeness.Infos, func(s string) bool { return strings.Contains(s, "no longer kept") }) {
		t.Errorf("a trace that the search didn't get to is said to be gone: %q", x.Completeness.Infos)
	}
}

// One step that can't be used costs itself, not the up to 100 traces that were asked for with it.
func TestTraceListsBadStep(t *testing.T) {
	first := atomic.Bool{}
	up := altered(t, asks("{ trace:id"), func(body map[string]any) {
		eachFound(body, func(_, set map[string]any) {
			steps := set["spans"].([]any)
			if len(steps) < 100 && first.CompareAndSwap(false, true) {
				bad := maps.Clone(steps[0].(map[string]any))
				bad["spanID"] = "0000000000000000"
				set["matched"], set["spans"] = len(steps)+1, append(steps, bad)
			}
		})
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	left := "1 step without a usable id or beginning was left out"
	splits := ofList[api.TraceSplitsResponse](t, h, "splits", listBody(firstSteps, ""))
	if splits.Traces != 200 || splits.Completeness.Truncated || !slices.Equal(splits.Completeness.Infos, []string{left}) {
		t.Errorf("splits: %d traces, %+v", splits.Traces, splits.Completeness)
	}
	first.Store(false)
	compare := ofList[api.TraceCompareResponse](t, h, "compare", listBody(firstSteps, `,"of":"requests",`+slowOnes))
	if len(compare.Rows) == 0 || compare.Completeness.Truncated || !slices.Contains(compare.Completeness.Infos, left) {
		t.Errorf("compare: %d rows, %+v", len(compare.Rows), compare.Completeness)
	}
}

// A name that the server keeps for itself may stand in the data: an attribute with it can't be asked for, and the others can.
func TestTraceListsReserved(t *testing.T) {
	label := func(l map[string]any) map[string]any {
		return map[string]any{"key": "resource.team.ALERTS", "value": l["value"]}
	}
	up := proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		rec := httptest.NewRecorder()
		next.ServeHTTP(rec, r)
		text := rec.Body.String()
		if isWhole(r.URL.Path) {
			text = strings.ReplaceAll(text, `"cloud.region"`, `"team.ALERTS"`)
		}
		writeJSONBody(w, text)
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	const left = "1 attribute wasn't looked at: this server keeps a word in its name for itself"
	splits := ofList[api.TraceSplitsResponse](t, h, "splits", listBody(firstSteps, ""))
	if attributeOf(t, splits.Items[0].Attribute) != "resource.service.name" || !slices.Contains(splits.Completeness.Infos, left) {
		t.Errorf("splits: %+v", splits)
	}
	up = altered(t, asks("| compare("), func(body map[string]any) {
		for _, x := range body["series"].([]any) {
			for i, l := range x.(map[string]any)["labels"].([]any) {
				if l := l.(map[string]any); l["key"] == "resource.cloud.region" {
					x.(map[string]any)["labels"].([]any)[i] = label(l)
				}
			}
		}
	})
	h, _ = queryGateway(t, up.URL, pulsusdb.Options{})
	compare := ofList[api.TraceCompareResponse](t, h, "compare", listBody(firstSteps, `,"of":"requests",`+slowOnes))
	if len(compare.Rows) == 0 || !slices.Contains(compare.Completeness.Infos, left) {
		t.Errorf("compare: %d rows, %+v", len(compare.Rows), compare.Completeness)
	}
}

// The longest time that the made-up source takes is one for the lists that look around it as well; the comparison does so by the same
// function, and would take long here.
func TestTraceListsLong(t *testing.T) {
	up := proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if q := r.Form.Get("q"); strings.Contains(q, "kind = consumer") || byIDs(q) && strings.Contains(q, "| compare(") { // the counts of the calls, over the same time as those of the groups: slow
			writeJSONBody(w, `{"series":[]}`)
			return
		}
		next.ServeHTTP(w, r)
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	times := fmt.Sprintf(`"from":%d,"to":%d`, listTo-8*dayMs, listTo)
	for route, body := range map[string]string{"splits": listBody(firstSteps, ""), "groups": listBody(firstSteps, `,"by":[`+byPlace+`]`), "held": heldBody(byPlace, tracegen.ID("typical")),
		"calls": callsBody(firstSteps, ""), "held/range": slicedBody(firstSteps, listFrom, listTo, 1, "")} {
		if route == "calls" && raceOn { // the made-up source makes all steps of 8 days four times, for which 20 s may be too short then
			continue
		}
		body = strings.Replace(body, fmt.Sprintf(`"from":%d,"to":%d`, listFrom, listTo), times, 1)
		if rec := postJSON(h, listPath(route, "demo"), body); rec.Code != 200 {
			t.Errorf("%s: %d %s", route, rec.Code, rec.Body.String())
		}
	}
}
