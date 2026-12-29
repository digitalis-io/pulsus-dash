package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

const (
	fieldsPath  = "/api/dash/v1/query/logql/fields?tenant=demo"
	valuesPath  = "/api/dash/v1/query/logql/field-values?tenant=demo"
	comparePath = "/api/dash/v1/query/logql/compare?tenant=demo"
	fieldsWin   = `"from":1767225600000,"to":1767229200000`
	fromMs      = int64(1767225600000)
	toMs        = int64(1767229200000)
)

func fieldsBody(query, extra string) string {
	q, _ := json.Marshal(query)
	return `{"query":` + string(q) + `,` + fieldsWin + extra + `}`
}

// lineSource is a database of made-up lines, one each everyMs, that answers the reads of these routes.
type lineSource struct {
	everyMs int64
	line    func(ms int64) string
	// countFails and valuesFails answer the metric queries with this status.
	countFails, valuesFails int
	values                  string // the vector's result of an instant query
	hold                    chan struct{}
	truncated               string // members after the data of an answer with lines or values
}

func (s *lineSource) serve(w http.ResponseWriter, r *http.Request) {
	if s.hold != nil {
		select {
		case <-s.hold:
		case <-r.Context().Done():
			return
		}
	}
	refuse := func(code int) {
		w.WriteHeader(code)
		_, _ = w.Write([]byte(`{"status":"error","errorType":"x","error":"pipeline error for series {app=\"private\"}"}`))
	}
	ns := func(name string) int64 {
		v, _ := strconv.ParseInt(strings.TrimLeft(r.Form.Get(name), "0"), 10, 64)
		return v / 1e6
	}
	w.Header().Set("Content-Type", "application/json")
	q := r.Form.Get("query")
	switch {
	case r.URL.Path == "/api/logs/v1/query":
		if s.valuesFails != 0 {
			refuse(s.valuesFails)
			return
		}
		_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"vector","result":[%s]}%s}`, s.values, s.truncated)
	case strings.HasPrefix(q, "sum(count_over_time("):
		if s.countFails != 0 {
			refuse(s.countFails)
			return
		}
		step, _ := strconv.ParseInt(strings.TrimSuffix(r.Form.Get("step"), "ms"), 10, 64)
		var vs []string
		for t := ns("start"); t <= ns("end"); t += step {
			vs = append(vs, fmt.Sprintf(`[%d.%03d,"%d"]`, t/1000, t%1000, t/s.everyMs-(t-step)/s.everyMs))
		}
		_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"matrix","result":[{"metric":{},"values":[%s]}]}}`, strings.Join(vs, ","))
	default:
		limit, _ := strconv.Atoi(r.Form.Get("limit"))
		var vs []string
		for t := ns("end") / s.everyMs * s.everyMs; t > ns("start") && len(vs) < limit; t -= s.everyMs {
			l, _ := json.Marshal(s.line(t))
			vs = append(vs, fmt.Sprintf(`["%d",%s,{"structuredMetadata":{"detected_level":"info"}}]`, t*1e6, l))
		}
		_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"streams","result":[{"stream":{"app":"x"},"values":[%s]}]}%s}`, strings.Join(vs, ","), s.truncated)
	}
}

func statusLine(ms int64) string {
	status := 200
	if ms/1000%10 == 0 {
		status = 502
	}
	return fmt.Sprintf(`{"status":%d,"trace":"t%d"}`, status, ms)
}

// getJSON decodes a 200 body, which must be as the API document has the schema of T's name.
func getJSON[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	if rec.Code != 200 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(rec.Body.Bytes()))
	if err == nil {
		err = apiSchema(t, reflect.TypeFor[T]().Name()).Validate(doc)
	}
	if err != nil {
		t.Errorf("not as api/openapi.yaml says: %v", err)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func apiSchema(t *testing.T, name string) *jsonschema.Schema {
	t.Helper()
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var doc any
	if err := yaml.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	j, _ := json.Marshal(doc)
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(j))
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	if err := c.AddResource("api.json", inst); err != nil {
		t.Fatal(err)
	}
	s, err := c.Compile("api.json#/components/schemas/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func fieldNamed(fs []api.LogField, name string) api.LogField {
	for _, f := range fs {
		if f.Name == name {
			return f
		}
	}
	return api.LogField{}
}

// unit:log-fields (T07-033).
func TestLogFieldsSample(t *testing.T) {
	// A status that no time or id of the log can have in it.
	line := func(ms int64) string { return strings.Replace(statusLine(ms), "502", "50277", 1) }
	src := &lineSource{everyMs: 1000, line: line} // 3,600 lines
	u := newLogUpstream(t, src.serve)
	h, logs := queryGateway(t, u.URL, pulsusdb.Options{})
	out := getJSON[api.LogqlFieldsResponse](t, postJSON(h, fieldsPath, fieldsBody(`{app="x"}`, `,"values":1`)))
	if s := out.Sample; s.Lines != 1000 || *s.Total != 3600 || s.Exact || s.Reads != 4 {
		t.Errorf("sample %+v", s)
	}
	st := fieldNamed(out.Fields, "status")
	if st.Lines != 1000 || st.Distinct != 2 || st.Type != "int" || len(st.Values) != 1 || st.Values[0] != (api.LogFieldValue{Value: "200", Lines: 900}) ||
		st.Parsers[0] != "json" || st.Source != "line" {
		t.Errorf("status %+v", st)
	}
	if l := out.Level; l == nil || l.Field != "detected_level" || l.Source != "metadata" || l.Lines != 1000 || len(l.Parsers) != 0 || out.Fields[0].Name != "detected_level" {
		t.Errorf("level %+v", l)
	}
	// One count and four reads, one in each quarter of the hour, 250 lines each.
	reqs := u.requests()
	if len(reqs) != 5 || reqs[0].Form.Get("query") != `sum(count_over_time({app="x"} [15m]))` {
		t.Fatalf("%d requests, first %v", len(reqs), reqs[0].Form)
	}
	ends := map[string]bool{}
	for _, r := range reqs[1:] {
		ends[r.Form.Get("end")] = true
		if r.Form.Get("limit") != "250" || r.Form.Get("query") != `{app="x"}` {
			t.Errorf("%v", r.Form)
		}
	}
	if len(ends) != 4 || !ends[logHi] {
		t.Errorf("ends %v", ends)
	}
	for _, private := range []string{"50277", "t1767", `app=`, "status\\\""} {
		if strings.Contains(logs.String(), private) {
			t.Errorf("the log has %q", private)
		}
	}
}

func TestLogFieldsOfAllLines(t *testing.T) {
	u := newLogUpstream(t, (&lineSource{everyMs: 10_000, line: statusLine}).serve)
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	out := getJSON[api.LogqlFieldsResponse](t, postJSON(h, fieldsPath, fieldsBody(`{app="x"}`, "")))
	if s := out.Sample; s.Lines != 360 || *s.Total != 360 || !s.Exact || s.Reads != 1 || len(u.requests()) != 2 {
		t.Errorf("%+v, %d requests", s, len(u.requests()))
	}
	// A stretch of 3 ms has no quarters, and nothing in it.
	out = getJSON[api.LogqlFieldsResponse](t, postJSON(h, fieldsPath, `{"query":"{app=\"x\"}","from":1767225600001,"to":1767225600004}`))
	if s := out.Sample; s.Lines != 0 || !s.Exact || len(out.Fields) != 0 || out.Level != nil {
		t.Errorf("%+v", out)
	}
}

func TestLogFieldsWithoutTheCount(t *testing.T) {
	for _, code := range []int{400, 422, 504} {
		src := &lineSource{everyMs: 1000, line: statusLine, countFails: code}
		u := newLogUpstream(t, src.serve)
		h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
		out := getJSON[api.LogqlFieldsResponse](t, postJSON(h, fieldsPath, fieldsBody(`{app="x"}`, "")))
		if s := out.Sample; s.Lines != 1000 || s.Total != nil || s.Exact || s.Reads != 4 {
			t.Errorf("%d: %+v", code, s)
		}
	}
	u := newLogUpstream(t, (&lineSource{countFails: 401}).serve)
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	wantError(t, "no access", postJSON(h, fieldsPath, fieldsBody(`{app="x"}`, "")), 502, "unavailable", "-", "")
	if n := len(u.requests()); n != 1 {
		t.Errorf("%d requests after a refusal of the credentials", n)
	}
}

// A part that answers too late is left out; without any the request fails.
func TestLogFieldsWithoutASlowPart(t *testing.T) {
	src := &lineSource{everyMs: 1000, line: statusLine}
	for all, name := range map[bool]string{false: "one", true: "all"} {
		u := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
			if q := r.Form.Get("query"); q == `{app="x"}` && (all || r.Form.Get("end") == "1767226500000000000") {
				w.WriteHeader(http.StatusGatewayTimeout)
				return
			}
			src.serve(w, r)
		})
		h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
		rec := postJSON(h, fieldsPath, fieldsBody(`{app="x"}`, ""))
		if all {
			wantError(t, name, rec, 504, "unavailable", "-", "")
			continue
		}
		if s := getJSON[api.LogqlFieldsResponse](t, rec).Sample; s.Lines != 750 || s.Reads != 4 || s.Missed != 1 || s.Exact || *s.Total != 3600 {
			t.Errorf("%+v", s)
		}
	}
}

// The parts that did answer were read to the end, but that isn't the whole stretch.
func TestLogFieldsWithAMissedPartAreNotAll(t *testing.T) {
	src := &lineSource{everyMs: 20_000, line: statusLine, countFails: 504}
	u := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Form.Get("end") == "1767226500000000000" {
			w.WriteHeader(http.StatusGatewayTimeout)
			return
		}
		src.serve(w, r)
	})
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	if s := getJSON[api.LogqlFieldsResponse](t, postJSON(h, fieldsPath, fieldsBody(`{app="x"}`, ""))).Sample; s.Exact || s.Missed != 1 || s.Lines != 135 || s.Total != nil {
		t.Errorf("%+v", s)
	}
}

func TestPartsFollowTheLines(t *testing.T) {
	s := stretch{0, 4000}
	qs := quartersOf(s)
	sum := func(ps []part) (n int) {
		for _, p := range ps {
			n += p.limit
		}
		return n
	}
	ps := partsOf(s, qs, []int64{1, 0, 9_000, 1_000_000})
	if len(ps) != 3 || ps[0].limit != 1 || ps[1].limit != 8 || sum(ps) != sampleLines || ps[2].stretch != (stretch{3000, 4000}) {
		t.Errorf("%+v", ps)
	}
	if qs = quartersOf(stretch{10, 21}); len(qs) != 4 || qs[0] != (stretch{10, 12}) || qs[3] != (stretch{18, 21}) {
		t.Errorf("%+v", qs)
	}
}

func TestLogFieldsRefusals(t *testing.T) {
	u := newLogUpstream(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) })
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	for _, c := range []struct{ name, path, body, pointer, key string }{
		{"a metric query", fieldsPath, fieldsBody(`rate({app="x"}[5m])`, ""), "/query", "logs.linesOnly"},
		{"text after a range", valuesPath, fieldsBody(`{app="x"}[5m])) or sum(count_over_time({app="y"}`, `,"field":"a"`), "/query", "logs.linesOnly"},
		{"no query", fieldsPath, `{` + fieldsWin + `}`, "/query", "field.required"},
		{"a month and more", fieldsPath, `{"query":"{app=\"x\"}","from":0,"to":2678400001}`, "/from", "range.too_long"},
		{"backwards", fieldsPath, `{"query":"{app=\"x\"}","from":5,"to":5}`, "/to", "field.range"},
		{"eleven values", fieldsPath, fieldsBody(`{app="x"}`, `,"values":11`), "/values", "field.range"},
		{"unknown member", fieldsPath, fieldsBody(`{app="x"}`, `,"limit":11`), "/limit", "field.unknown"},
		{"no variable", fieldsPath, fieldsBody(`{app="$app"}`, ""), "/vars/app", "variable.missing"},
		{"no field", valuesPath, fieldsBody(`{app="x"}`, ""), "/field", "field.required"},
		{"a source", valuesPath, fieldsBody(`{app="x"}`, `,"field":"a","source":"b"`), "/source", "field.range"},
		{"a limit", valuesPath, fieldsBody(`{app="x"}`, `,"field":"a","limit":101`), "/limit", "field.range"},
		{"half a reference", comparePath, fieldsBody(`{app="x"}`, `,"ref_from":1`), "/ref_to", "field.required"},
		{"overlap", comparePath, fieldsBody(`{app="x"}`, `,"ref_from":1767225000000,"ref_to":1767225600001`), "/ref_to", "compare.overlap"},
		{"a long selection", comparePath, `{"query":"{app=\"x\"}","from":0,"to":604800001}`, "/from", "range.too_long"},
		{"before 1970", comparePath, `{"query":"{app=\"x\"}","from":5,"to":100}`, "/from", "field.range"},
	} {
		wantError(t, c.name, postJSON(h, c.path, c.body), 400, "invalid", c.pointer, c.key)
	}
	wantError(t, "reserved", postJSON(h, fieldsPath, fieldsBody(`{source="pulsus-dash"}`, "")), 400, "virtual_unsupported", "/query", "query.reserved")
	wantError(t, "tenant", postJSON(h, "/api/dash/v1/query/logql/fields?tenant=other", fieldsBody(`{app="x"}`, "")), 404, "not_found", "-", "")
	if n := len(u.requests()); n != 0 {
		t.Errorf("%d requests to the database", n)
	}
}

func TestLogFieldsTooMuch(t *testing.T) {
	for _, c := range []struct {
		name, reason string
		answer       http.HandlerFunc
	}{
		{"streams", "too_many_streams", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(422)
			_, _ = w.Write([]byte("query too broad: resolved 100001 streams, exceeding the 100000-stream cap"))
		}},
		{"lines", "lines_too_large", (&lineSource{everyMs: 1000, line: func(int64) string { return strings.Repeat("x", 100_000) }}).serve},
	} {
		u := newLogUpstream(t, c.answer)
		h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
		e := wantError(t, c.name, postJSON(h, fieldsPath, fieldsBody(`{app="x"}`, "")), 422, "too_broad", "-", "")
		if e.Error.Hint["reason"] != c.reason || e.Error.Hint["action"] != "narrow" {
			t.Errorf("%s: %+v", c.name, e.Error)
		}
	}
}

func TestLogFieldValues(t *testing.T) {
	const vector = `{"metric":{"pulsus_dash_field":"502"},"value":[1767229200,"360"]},{"metric":{"pulsus_dash_field":"200"},"value":[1767229200,"3240"]}`
	ask := func(t *testing.T, src *lineSource, extra string) (api.LogqlFieldValuesResponse, []upReq) {
		t.Helper()
		u := newLogUpstream(t, src.serve)
		h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
		rec := postJSON(h, valuesPath, fieldsBody(`{app="x"}`, extra))
		if strings.Contains(rec.Body.String(), "private") {
			t.Errorf("the database's text is in the answer: %s", rec.Body)
		}
		return getJSON[api.LogqlFieldValuesResponse](t, rec), u.requests()
	}
	out, reqs := ask(t, &lineSource{everyMs: 1000, line: statusLine, values: vector}, `,"field":"status","limit":1`)
	if !out.Exact || *out.Lines != 3600 || out.Reason != nil || !out.More || len(out.Values) != 1 || out.Values[0].Lines != 3240 || out.Field.Distinct != 2 || len(reqs) != 6 {
		t.Errorf("%+v, %d requests", out, len(reqs))
	}
	if q := reqs[5].Form; q.Get("query") != `topk(2, sum by (pulsus_dash_field) (count_over_time({app="x"} | json pulsus_dash_field="[\"status\"]" | __error__="" | pulsus_dash_field!="" | keep pulsus_dash_field [1h])))` ||
		q.Get("time") != logHi {
		t.Errorf("%v", q)
	}
	for _, c := range []struct {
		name, extra, reason string
		src                 *lineSource
		requests            int
		values              int
	}{
		{"all lines were read", `,"field":"status"`, "", &lineSource{everyMs: 9000, line: statusLine}, 2, 2},
		{"an id", `,"field":"trace"`, "many_values", &lineSource{everyMs: 1000, line: statusLine}, 5, 50},
		{"nobody has it", `,"field":"nope"`, "not_in_sample", &lineSource{everyMs: 1000, line: statusLine}, 5, 0},
		{"too many to parse", `,"field":"status"`, "many_lines", &lineSource{everyMs: 5, line: statusLine}, 5, 2},
		{"nobody knows how many", `,"field":"status"`, "many_lines", &lineSource{everyMs: 1000, line: statusLine, countFails: 504}, 5, 2},
		{"two parsers", `,"field":"status"`, "many_places", &lineSource{everyMs: 1000, line: func(ms int64) string {
			if ms%2000 == 0 {
				return `status=1`
			}
			return `{"status":2}`
		}}, 5, 2},
		{"slow", `,"field":"status"`, "too_slow", &lineSource{everyMs: 1000, line: statusLine, valuesFails: 504}, 6, 2},
		{"large", `,"field":"status"`, "too_large", &lineSource{everyMs: 1000, line: statusLine, valuesFails: 422}, 6, 2},
		{"refused", `,"field":"status"`, "failed", &lineSource{everyMs: 1000, line: statusLine, valuesFails: 400}, 6, 2},
		{"busy", `,"field":"status"`, "busy", &lineSource{everyMs: 1000, line: statusLine, valuesFails: 429}, 6, 2},
	} {
		out, reqs = ask(t, c.src, c.extra)
		reason := ""
		if out.Reason != nil {
			reason = string(*out.Reason)
		}
		if reason != c.reason || out.Exact != (reason == "") || len(reqs) != c.requests || len(out.Values) != c.values || *out.Lines != int64(out.Sample.Lines) {
			t.Errorf("%s: %q, exact %v, %d requests, %d values, of %d lines", c.name, reason, out.Exact, len(reqs), len(out.Values), *out.Lines)
		}
	}
	// A label needs no parsing, so the number of lines is no reason.
	out, _ = ask(t, &lineSource{everyMs: 5, line: statusLine, values: `{"metric":{"detected_level":"info"},"value":[1767229200,"720000"]}`}, `,"field":"detected_level","source":"metadata"`)
	if !out.Exact || out.Values[0].Lines != 720_000 {
		t.Errorf("%+v", out)
	}
}

// unit:log-compare (T07-033).
func TestLogCompare(t *testing.T) {
	src := &lineSource{everyMs: 1000, line: func(ms int64) string {
		if ms > fromMs && ms/1000%2 == 0 {
			return `{"status":502,"upstream":"payments"}`
		}
		return `{"status":200,"upstream":"stock"}`
	}}
	u := newLogUpstream(t, src.serve)
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	out := getJSON[api.LogqlCompareResponse](t, postJSON(h, comparePath, fieldsBody(`{app="x"}`, "")))
	if !out.Enough || out.Selection.From != fromMs || out.Reference.From != 2*fromMs-toMs || out.Reference.To != fromMs || out.Selection.Sample.Lines != 1000 {
		t.Fatalf("%+v", out)
	}
	if len(out.Differences) != 4 {
		t.Fatalf("%+v", out.Differences)
	}
	if d := out.Differences[1]; d.Field != "status" || *d.Value != "502" || d.Selection != (api.LogShare{Lines: 500, Share: .5}) || d.Reference.Lines != 0 || d.Change != .5 {
		t.Errorf("%+v", d)
	}
	if n := len(u.requests()); n != 10 {
		t.Errorf("%d requests", n)
	}
	// Ten lines each: whatever they say, it is no finding.
	out = getJSON[api.LogqlCompareResponse](t, postJSON(h, comparePath,
		`{"query":"{app=\"x\"}","from":1767225600000,"to":1767225610000,"ref_from":1767225000000,"ref_to":1767225010000}`))
	if out.Enough || out.Differences == nil || len(out.Differences) != 0 || out.Selection.Sample.Lines != 10 || !out.Selection.Sample.Exact {
		t.Errorf("%+v", out)
	}
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal(what)
		}
	}
}

func (g *flights) waitingFor() (n int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, f := range g.m {
		n += f.waiting
	}
	return n
}

// analysisServer is the routes alone, to look inside.
func analysisServer(url string, o pulsusdb.Options) *analysisRoutes {
	b := core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: url, Kind: "pulsusdb"}
	d := Deps{Logger: slog.New(slog.DiscardHandler), PulsusDB: pulsusdb.New(o), Now: time.Now, Bootstrap: func(context.Context) (core.BootstrapView, error) {
		return core.BootstrapView{Org: core.Org{ID: pdbOrg}, Bindings: []core.TenantBinding{b}}, nil
	}}
	return newAnalysisRoutes(&dataRoutes{d: d})
}

func (a *analysisRoutes) ask(ctx context.Context, h http.HandlerFunc, path, body string) *httptest.ResponseRecorder {
	rc := &core.RequestCtx{Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
	r := httptest.NewRequest("POST", path, strings.NewReader(body)).WithContext(context.WithValue(ctx, requestCtxKey{}, rc))
	w := httptest.NewRecorder()
	h(w, r)
	return w
}

func TestIdenticalRequestsAreOne(t *testing.T) {
	src := &lineSource{everyMs: 1000, line: statusLine, hold: make(chan struct{})}
	u := newLogUpstream(t, src.serve)
	a := analysisServer(u.URL, pulsusdb.Options{})
	var wg sync.WaitGroup
	leave := make([]context.CancelFunc, 6)
	codes := make([]int, 6)
	for i := range 6 {
		ctx, cancel := context.WithCancel(context.Background())
		leave[i] = cancel
		defer cancel()
		wg.Go(func() { // the number of values is no other sample
			codes[i] = a.ask(ctx, a.serveFields, fieldsPath, fieldsBody(`{app="x"}`, fmt.Sprintf(`,"values":%d`, 1+i%3))).Body.Len()
		})
	}
	eventually(t, "six wait", func() bool { return a.flights.waitingFor() == 6 })
	leave[0]() // whoever asked, first or not, may go
	leave[3]()
	eventually(t, "four wait", func() bool { return a.flights.waitingFor() == 4 })
	close(src.hold)
	wg.Wait()
	if n := len(u.requests()); n != 5 {
		t.Errorf("%d requests to the database", n)
	}
	for i, n := range codes {
		if (n == 0) != (i == 0 || i == 3) {
			t.Errorf("request %d: %d bytes", i, n)
		}
	}
}

func TestTheWorkEndsWithTheLastRequest(t *testing.T) {
	src := &lineSource{everyMs: 1000, line: statusLine, hold: make(chan struct{})}
	u := newLogUpstream(t, src.serve)
	a := analysisServer(u.URL, pulsusdb.Options{})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan int)
	go func() { done <- a.ask(ctx, a.serveCompare, comparePath, fieldsBody(`{app="x"}`, "")).Body.Len() }()
	eventually(t, "both counts are asked for", func() bool { return len(u.requests()) == 2 })
	cancel()
	if n := <-done; n != 0 {
		t.Errorf("%d bytes for somebody who has gone", n)
	}
	for _, r := range u.requests() {
		select {
		case <-r.Done:
		case <-time.After(10 * time.Second):
			t.Fatal("the database still works on it")
		}
	}
	if n := len(u.requests()); n != 2 || a.flights.waitingFor() != 0 {
		t.Errorf("%d requests", n)
	}
}

func TestAnalysisTakesAQuarterOfThePlaces(t *testing.T) {
	src := &lineSource{everyMs: 1000, line: statusLine, hold: make(chan struct{})}
	u := newLogUpstream(t, src.serve)
	a := analysisServer(u.URL, pulsusdb.Options{TenantConcurrency: 8})
	a.wait = 50 * time.Millisecond
	var wg sync.WaitGroup
	for i := range 2 {
		wg.Go(func() {
			a.ask(context.Background(), a.serveFields, fieldsPath, fieldsBody(fmt.Sprintf(`{app="x%d"}`, i), ""))
		})
	}
	eventually(t, "two reads", func() bool { return len(u.requests()) == 2 })
	rec := a.ask(context.Background(), a.serveFields, fieldsPath, fieldsBody(`{app="z"}`, ""))
	if e := wantError(t, "no place", rec, 429, "budget_exhausted", "-", ""); e.Error.Hint["reason"] != "tenant_concurrency" || rec.Header().Get("Retry-After") == "" {
		t.Errorf("%+v", e)
	}
	if n := len(u.requests()); n != 2 {
		t.Errorf("%d requests", n)
	}
	close(src.hold)
	wg.Wait()
}

// The work runs outside the request's goroutine, where nothing else would catch a panic.
func TestAPanicInTheSharedWorkIsAnAnswer(t *testing.T) {
	logs := &syncBuffer{}
	a := analysisServer("http://127.0.0.1:1", pulsusdb.Options{})
	a.q.d.Logger = slog.New(slog.NewJSONHandler(logs, nil))
	_, err := a.run(context.Background(), "k", func(context.Context) (any, error) { panic("a private line") })
	if err == nil || !strings.Contains(logs.String(), "stack") || strings.Contains(logs.String(), "a private line") {
		t.Errorf("%v, log %s", err, logs)
	}
	if e := a.q.failure(context.Background(), err); e.status != 500 || a.flights.waitingFor() != 0 {
		t.Errorf("%+v", e)
	}
}

// panicBody panics once its answer is being read.
type panicBody struct{ io.ReadCloser }

func (panicBody) Read([]byte) (int, error) { panic("a private line") }

type panicLines struct{}

func (panicLines) RoundTrip(r *http.Request) (*http.Response, error) {
	res, err := http.DefaultTransport.RoundTrip(r)
	if err == nil && r.URL.Query().Get("query") == `{app="x"}` {
		res.Body = panicBody{res.Body}
	}
	return res, err
}

// Lines are read and parsed in goroutines of their own; a panic there would end the server for everybody.
func TestAPanicInAReadIsAnAnswer(t *testing.T) {
	u := newLogUpstream(t, (&lineSource{everyMs: 1000, line: statusLine}).serve)
	for name, path := range map[string]string{"fields": fieldsPath, "compare": comparePath} {
		h, logs := queryGateway(t, u.URL, pulsusdb.Options{Transport: panicLines{}})
		wantError(t, name, postJSON(h, path, fieldsBody(`{app="x"}`, "")), 500, "internal", "-", "")
		if !strings.Contains(logs.String(), "stack") || strings.Contains(logs.String(), "a private line") {
			t.Errorf("%s: log %s", name, logs)
		}
		// Nor does it keep the tenant's place: there are 16, and the boards share them.
		for range 20 {
			postJSON(h, path, fieldsBody(`{app="x"}`, ""))
		}
		if rec := postJSON(h, path, fieldsBody(`{app="z"}`, "")); rec.Code != 200 {
			t.Errorf("%s, after the panics: %d %s", name, rec.Code, rec.Body)
		}
	}
}

// A text that reads as a number no float holds is a text.
func TestLogFieldsOfHugeNumbers(t *testing.T) {
	u := newLogUpstream(t, (&lineSource{everyMs: 10_000, line: func(int64) string { return `{"sha":"8035e742","n":"1e999","ok":2.5}` }}).serve)
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	out := getJSON[api.LogqlFieldsResponse](t, postJSON(h, fieldsPath, fieldsBody(`{app="x"}`, "")))
	for name, typ := range map[string]string{"sha": "string", "n": "string", "ok": "float"} {
		if f := fieldNamed(out.Fields, name); string(f.Type) != typ || (f.Min != nil) != (typ == "float") {
			t.Errorf("%s: %+v", name, f)
		}
	}
	getJSON[api.LogqlFieldValuesResponse](t, postJSON(h, valuesPath, fieldsBody(`{app="x"}`, `,"field":"sha"`)))
}

// manyFields is a line with n fields of its own at i, and one that all lines have at the end.
func manyFields(i int64, n int) string {
	var b strings.Builder
	b.WriteByte('{')
	for f := range n {
		fmt.Fprintf(&b, `"f%d_%d":1,`, i, f)
	}
	return b.String() + `"svc":"a"}`
}

// Lines whose fields could not all be read are counted as such, and nothing about fields is exact then.
func TestLogFieldsOfPartlyReadLines(t *testing.T) {
	for name, odd := range map[string]string{
		"long lines":  `{"svc":"a","text":"` + strings.Repeat("x", 70_000) + `"}`,
		"many fields": manyFields(0, 250),
	} {
		line := func(ms int64) string {
			if ms/20_000%2 == 0 {
				return odd
			}
			return `{"svc":"a"}`
		}
		src := &lineSource{everyMs: 20_000, line: line, values: `{"metric":{"pulsus_dash_field":"a"},"value":[1767229200,"180"]}`} // 180 lines
		u := newLogUpstream(t, src.serve)
		h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
		out := getJSON[api.LogqlFieldsResponse](t, postJSON(h, fieldsPath, fieldsBody(`{app="x"}`, "")))
		if s := out.Sample; s.Lines != 180 || s.Exact || s.Partial != 90 || *s.Total != 180 {
			t.Errorf("%s: %+v", name, s)
		}
		// The count of the database is of all lines, so that may be called exact; a label needs no text.
		v := getJSON[api.LogqlFieldValuesResponse](t, postJSON(h, valuesPath, fieldsBody(`{app="x"}`, `,"field":"svc"`)))
		if n := len(u.requests()); !v.Exact || len(v.Values) != 1 || v.Values[0].Lines != 180 || n != 5 {
			t.Errorf("%s: %+v, %d requests", name, v, n)
		}
		v = getJSON[api.LogqlFieldValuesResponse](t, postJSON(h, valuesPath, fieldsBody(`{app="x"}`, `,"field":"app"`)))
		if n := len(u.requests()); !v.Exact || v.Values[0].Lines != 180 || n != 7 {
			t.Errorf("%s, a label: %+v, %d requests", name, v, n)
		}
	}
}

func TestLogCompareLeavesOutPartlyReadLines(t *testing.T) {
	src := &lineSource{everyMs: 20_000, line: func(ms int64) string {
		if ms > fromMs && ms/20_000%2 == 0 {
			return `{"svc":"a","text":"` + strings.Repeat("x", 70_000) + `"}`
		}
		return `{"svc":"a"}`
	}}
	u := newLogUpstream(t, src.serve)
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	out := getJSON[api.LogqlCompareResponse](t, postJSON(h, comparePath, fieldsBody(`{app="x"}`, "")))
	if !out.Enough || len(out.Differences) != 0 || out.Selection.Sample.Partial != 90 || out.Reference.Sample.Partial != 0 {
		t.Errorf("%+v", out)
	}
}

// Of a line with too many fields the first are read. They count for what is there, not in a share.
func TestLogCompareSharesAreOfWholeLines(t *testing.T) {
	src := &lineSource{everyMs: 20_000, line: func(ms int64) string {
		if ms <= fromMs {
			return `{"svc":"b"}`
		}
		l := fmt.Sprintf(`{"svc":"a","id":"i%d"`, ms)
		if ms/20_000%2 == 0 {
			l += "," + strings.TrimPrefix(strings.Replace(manyFields(0, 250), `,"svc":"a"`, "", 1), "{")
			return l
		}
		return l + "}"
	}}
	u := newLogUpstream(t, src.serve)
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	out := getJSON[api.LogqlCompareResponse](t, postJSON(h, comparePath, fieldsBody(`{app="x"}`, "")))
	got := map[string]api.LogShare{}
	for _, d := range out.Differences {
		v := ""
		if d.Value != nil {
			v = *d.Value
		}
		got[d.Field+"="+v] = d.Selection
	}
	if len(got) != 3 || got["svc=a"] != (api.LogShare{Lines: 90, Share: 1}) || got["id="] != (api.LogShare{Lines: 90, Share: 1}) || !out.EnoughInText ||
		out.Selection.Sample.Partial != 90 {
		t.Errorf("%+v, sample %+v", got, out.Selection.Sample)
	}
}

func TestLogCompareSaysWhenTheTextWasNotRead(t *testing.T) {
	src := &lineSource{everyMs: 20_000, line: func(ms int64) string {
		if ms > fromMs {
			return `{"status":502,"text":"` + strings.Repeat("x", 70_000) + `"}`
		}
		return `{"status":200}`
	}}
	u := newLogUpstream(t, src.serve)
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	out := getJSON[api.LogqlCompareResponse](t, postJSON(h, comparePath, fieldsBody(`{app="x"}`, "")))
	if !out.Enough || out.EnoughInText || len(out.Differences) != 0 {
		t.Errorf("%+v", out)
	}
}

func TestLogCompareSaysWhenFieldsWereLeftOut(t *testing.T) {
	src := &lineSource{everyMs: 1000, line: func(ms int64) string {
		if ms > fromMs && ms <= toMs && ms/1000%2 == 0 {
			return `{"svc":"a"}`
		}
		if ms > fromMs {
			return strings.Replace(manyFields(ms, 150), `,"svc":"a"`, "", 1)
		}
		return `{"svc":"a"}`
	}}
	u := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) { src.serve(w, r) })
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	if out := getJSON[api.LogqlCompareResponse](t, postJSON(h, comparePath, fieldsBody(`{app="x"}`, ""))); !out.MoreFields {
		t.Errorf("more fields: %v", out.MoreFields)
	}
}

// What the database itself cut is not all there is.
func TestTruncatedAnswersAreNotExact(t *testing.T) {
	const cut = `,"truncated":true`
	u := newLogUpstream(t, (&lineSource{everyMs: 10_000, line: statusLine, truncated: cut}).serve)
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	out := getJSON[api.LogqlFieldsResponse](t, postJSON(h, fieldsPath, fieldsBody(`{app="x"}`, "")))
	if out.Sample.Exact || !out.Completeness.Truncated {
		t.Errorf("%+v", out.Sample)
	}
	v := getJSON[api.LogqlFieldValuesResponse](t, postJSON(h, valuesPath, fieldsBody(`{app="x"}`, `,"field":"status"`)))
	if v.Exact || v.Reason == nil || *v.Reason != "too_large" {
		t.Errorf("%+v", v)
	}
	u = newLogUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		writeJSONBody(w, `{"status":"success","data":[{"__name__":"up","job":"a"}],"truncated":true}`)
	})
	h, _ = queryGateway(t, u.URL, pulsusdb.Options{})
	if m := getJSON[api.PromMetricCardinalityResponse](t, get(h, cardinalityPath+"/up?tenant=demo")); m.Complete {
		t.Errorf("%+v", m)
	}
}

// slowSource answers like src, each read after d.
func slowSource(src *lineSource, d time.Duration) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(d):
			src.serve(w, r)
		case <-r.Context().Done():
		}
	}
}

// Reads of one request wait for each other as long as its time lasts, however few places there are.
func TestARequestNeverRefusesItself(t *testing.T) {
	for _, n := range []int{1, 2, 4, 8, 16} {
		u := newLogUpstream(t, slowSource(&lineSource{everyMs: 1000, line: statusLine}, 100*time.Millisecond))
		a := analysisServer(u.URL, pulsusdb.Options{TenantConcurrency: n})
		a.wait = 20 * time.Millisecond
		for name, h := range map[string]http.HandlerFunc{fieldsPath: a.serveFields, comparePath: a.serveCompare} {
			if rec := a.ask(context.Background(), h, name, fieldsBody(`{app="x"}`, "")); rec.Code != 200 {
				t.Errorf("%d places, %s: %d %s", n, name, rec.Code, rec.Body)
			}
		}
	}
}

func TestOneCompareLeavesRoomForAnother(t *testing.T) {
	src := &lineSource{everyMs: 1000, line: statusLine}
	hold := make(chan struct{})
	var held atomic.Int32
	u := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Form.Get("query") == `{app="x"}` { // its lines: four parts on each side
			held.Add(1)
			select {
			case <-hold:
			case <-r.Context().Done():
			}
		}
		src.serve(w, r)
	})
	a := analysisServer(u.URL, pulsusdb.Options{}) // the default
	a.wait = 20 * time.Millisecond
	var wg sync.WaitGroup
	wg.Go(func() { a.ask(context.Background(), a.serveCompare, comparePath, fieldsBody(`{app="x"}`, "")) })
	eventually(t, "two parts are read", func() bool { return held.Load() == 2 })
	time.Sleep(50 * time.Millisecond) // for any more
	if rec := a.ask(context.Background(), a.serveCompare, comparePath, fieldsBody(`{app="z"}`, "")); rec.Code != 200 {
		t.Errorf("the second: %d %s", rec.Code, rec.Body)
	}
	close(hold)
	wg.Wait()
}

// The time of the run can end during the exact count: the sample is there already, and is the answer.
func TestTheSampleOutlivesTheExactCount(t *testing.T) {
	src := &lineSource{everyMs: 1000, line: statusLine}
	u := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/logs/v1/query" {
			<-r.Context().Done()
			return
		}
		src.serve(w, r)
	})
	a := analysisServer(u.URL, pulsusdb.Options{})
	a.within = 2 * time.Second
	out := getJSON[api.LogqlFieldValuesResponse](t, a.ask(context.Background(), a.serveFieldValues, valuesPath, fieldsBody(`{app="x"}`, `,"field":"status"`)))
	if out.Exact || out.Reason == nil || *out.Reason != "too_slow" || len(out.Values) != 2 || out.Sample.Lines != 1000 {
		t.Errorf("%+v", out)
	}
}

func TestFlightsEndAndStartAnew(t *testing.T) {
	var g flights
	ended := make(chan error, 1)
	block := make(chan struct{})
	ctx, leave := context.WithCancel(context.Background())
	left := make(chan struct{})
	started := make(chan struct{})
	go func() {
		defer close(left)
		_, _ = g.do(ctx, "k", time.Hour, func(ctx context.Context) (any, error) {
			close(started)
			<-ctx.Done()
			ended <- ctx.Err()
			<-block // it takes a while to stop
			return "old", nil
		})
	}()
	<-started
	leave()
	<-left
	select {
	case err := <-ended:
		if !errors.Is(err, context.Canceled) {
			t.Error(err)
		}
	case <-time.After(10 * time.Second):
		t.Error("the work goes on though everybody has gone")
	}
	// Who comes while the old work is still stopping doesn't get its remains.
	got := make(chan any, 1)
	go func() {
		v, _ := g.do(context.Background(), "k", time.Hour, func(context.Context) (any, error) { return "new", nil })
		got <- v
	}()
	select {
	case v := <-got:
		if v != "new" {
			t.Error(v)
		}
	case <-time.After(10 * time.Second):
		t.Error("the second waits for the work of the first")
	}
	close(block)
}
