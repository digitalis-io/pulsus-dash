package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
)

const (
	tracePath   = "/api/dash/v1/query/traceql/range?tenant=demo"
	traceWin    = `"from":1767268800000,"to":1767272400000,"width_px":60`
	tagsPath    = "/api/dash/v1/traces/tags?tenant=demo"
	traceWindow = "&from=1767268800000&to=1767272400000"
)

// madeUp is a gateway over the made-up traces.
func madeUp(t *testing.T) (*pulsusfake.Fake, http.Handler) {
	t.Helper()
	f := pulsusfake.New(nil, pulsusfake.Options{Traces: true})
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	h, _ := queryGateway(t, srv.URL, pulsusdb.Options{})
	return f, h
}

func traceBody(query, extra string) string {
	q, _ := json.Marshal(query)
	return `{"query":` + string(q) + `,` + traceWin + extra + `}`
}

func tagValues(tag, extra string) string {
	return "/api/dash/v1/traces/tag/" + url.PathEscape(tag) + "/values?tenant=demo" + traceWindow + extra
}

// ofSchema checks that a body is one of the API's schema name, and decodes it into dst.
func ofSchema(t *testing.T, what, name string, rec *httptest.ResponseRecorder, dst any) {
	t.Helper()
	v, err := jsonschema.UnmarshalJSON(strings.NewReader(rec.Body.String()))
	if err != nil {
		t.Fatalf("%s: %d %.300s: %v", what, rec.Code, rec.Body.String(), err)
	}
	if err := traceSchema(t, name).Validate(v); err != nil {
		t.Errorf("%s: %d %.500s: %v", what, rec.Code, rec.Body.String(), err)
	}
	if dst != nil {
		if err := json.Unmarshal(rec.Body.Bytes(), dst); err != nil {
			t.Fatal(err)
		}
	}
}

type tracesAnswer struct {
	Kind    string
	Planned struct {
		Query, Expanded string
		Bytes           int
		StepMs          int64 `json:"step_ms"`
	}
	Start, End, Step int64
	Traces           []struct {
		TraceID    string `json:"trace_id"`
		Name       *string
		StartNs    string `json:"start_ns"`
		DurationNs int64  `json:"duration_ns"`
		Matched    int
		Failed     *bool
	}
	Frames []struct {
		Key           string
		Labels, Types map[string]string
		Timestamps    []int64
		Values        []any
	}
	Completeness struct {
		Truncated       bool
		Warnings, Infos []string
	}
}

// unit:traceql-routes (T06-021, T06-031): a search and numbers over time, over the made-up traces.
func TestTraceqlRange(t *testing.T) {
	fake, h := madeUp(t)
	ask := func(query, extra string) (a tracesAnswer) {
		t.Helper()
		rec := postJSON(h, tracePath, traceBody(query, extra))
		if rec.Code != 200 {
			t.Fatalf("%s: %d %s", query, rec.Code, rec.Body.String())
		}
		ofSchema(t, query, "TraceqlRangeResponse", rec, &a)
		return a
	}
	const all = `{ nestedSetParent < 0 }`
	a := ask(all, "")
	if a.Kind != "traces" || a.Planned.Query != all+" | select(status)" || a.Planned.Expanded != all || a.Planned.Bytes != len(a.Planned.Query) ||
		a.Planned.StepMs != 60_000 || a.Start != 1767268800000 || a.End != 1767272400000 || len(a.Traces) != 50 {
		t.Fatalf("a search: %d traces, %+v", len(a.Traces), a.Planned)
	}
	if !a.Completeness.Truncated || len(a.Completeness.Infos) != 1 {
		t.Errorf("50 of more: %+v", a.Completeness)
	}
	yes, no := 0, 0
	for i, tr := range a.Traces {
		if tr.Name == nil || tr.Failed == nil || tr.Matched != 1 || tr.DurationNs == 0 || i > 0 && tr.StartNs > a.Traces[i-1].StartNs {
			t.Fatalf("trace %d: %+v", i, tr)
		}
		if *tr.Failed {
			yes++
		} else {
			no++
		}
	}
	failed := ask(`{ nestedSetParent < 0 && status = error }`, `,"limit":1000`)
	if no == 0 || len(failed.Traces) == 0 || failed.Completeness.Truncated || !*failed.Traces[0].Failed {
		t.Errorf("failed: %d of the 50, %d not; %d in the hour", yes, no, len(failed.Traces))
	}
	if r := fake.Requests(); r[0].Form.Get("limit") != "51" || r[0].Form.Get("start") != "1767268800000000000" || r[0].Form.Get("end") != "1767272400000000000" {
		t.Errorf("sent %v", r[0].Form)
	}

	// Values keep their types: the text finds nothing where the number does.
	if n := len(ask(`{ span.attempt = 1 }`, "").Traces); n == 0 {
		t.Error("no attempt 1")
	}
	if n := len(ask(`{ span.attempt = "1" }`, "").Traces); n != 0 {
		t.Errorf("%d traces with the text 1", n)
	}
	a = ask(`{ } | count_over_time() by (span.attempt, kind)`, "")
	typed := false
	for _, f := range a.Frames {
		if f.Types["kind"] != "keyword" {
			t.Errorf("kind is of type %q", f.Types["kind"])
		}
		if _, has := f.Labels["span.attempt"]; has != (f.Types["span.attempt"] == "int") {
			t.Errorf("labels %v, types %v", f.Labels, f.Types)
		}
		typed = typed || f.Types["span.attempt"] == "int"
	}
	if a.Kind != "series" || a.Step != 60_000 || len(a.Frames) < 2 || !typed || len(a.Frames[0].Values) != 61 || a.Planned.Query != a.Planned.Expanded {
		t.Errorf("numbers: %s, %d frames at %d", a.Kind, len(a.Frames), a.Step)
	}
	// A minute without steps has no percentile, and a count of 0.
	const rare = `{ span.attempt = 3 }`
	none, zero := 0, 0
	for _, v := range ask(rare+` | quantile_over_time(duration, .5)`, "").Frames[0].Values {
		if v == nil {
			none++
		}
	}
	for _, v := range ask(rare+` | count_over_time()`, "").Frames[0].Values {
		if v == 0.0 {
			zero++
		}
	}
	if none == 0 || none != zero {
		t.Errorf("%d minutes without a percentile, %d with a count of 0", none, zero)
	}
	// A variable and the filters of a board; a step no less than asked.
	fake.Reset()
	a = ask(`{ .hall = "$h" || .x = "y" } | rate()`, `,"vars":{"h":"a\"b"},"filters":[{"name":"region","value":"z"}],"min_step_ms":300000`)
	const sent = `{( .hall = "a\"b" || .x = "y" ) && .region = "z" } | rate()`
	if r := fake.Requests(); len(r) != 1 || r[0].Form.Get("q") != sent || r[0].Form.Get("step") != "300000ms" || a.Planned.Query != sent ||
		a.Planned.Expanded != `{ .hall = "a\"b" || .x = "y" } | rate()` || a.Step != 300_000 {
		t.Errorf("sent %+v, planned %+v", r, a.Planned)
	}
	// `failed` is of the status alone, asked for once; and a measure that is 0 isn't said to have had no step.
	for query, want := range map[string]string{`{ status = error } | select(status, name)`: "true", `{ status = error } | select(name)`: "true",
		`{ status = error } | select(span.status)`: "null"} {
		a = ask(query, "")
		for _, tr := range a.Traces {
			if got, _ := json.Marshal(tr.Failed); string(got) != want {
				t.Fatalf("%s: failed is %s", query, got)
			}
		}
		if len(a.Traces) == 0 {
			t.Errorf("%s: nothing was found", query)
		}
	}
	if a = ask(rare+` | min_over_time(span.attempt)`, ""); !slices.ContainsFunc(a.Completeness.Infos, func(s string) bool { return strings.Contains(s, "or the number was 0") }) {
		t.Errorf("a least number that may be 0: %+v", a.Completeness)
	}
	// Two steps of one request are searched.
	ask(`{ kind = server } && { kind = client }`, "")
}

var (
	judgeString = regexp.MustCompile("\"(?:[^\"\\\\\n]|\\\\.)*\"|`[^`]*`")
	judgeSteps  = regexp.MustCompile(`\{(?:\(([^{}]*)\) &&\s*|\s*)\.env = Q \}`)
	judgeCall   = regexp.MustCompile(`[a-z_]+\s*\([^()]*\)`)
	judgeGroup  = regexp.MustCompile(`\(([^()]*)\)`)
	judgeBeside = regexp.MustCompile(`\|\||&&`)
	judgeSign   = regexp.MustCompile(`[&<>!~=]+`)
)

// eachPartFiltered judges a text that was planned with a filter of env, by reducing it from within and apart from the planner: each
// part of it begins with a `{ … }` that the filter holds for.
func eachPartFiltered(text string) bool {
	text = judgeString.ReplaceAllString(text, "Q")
	if strings.Contains(text, "'") || strings.Contains(text, "/*") {
		return false
	}
	ok := true
	text = judgeSteps.ReplaceAllStringFunc(text, func(s string) string {
		depth := 0
		for _, c := range judgeSteps.FindStringSubmatch(s)[1] {
			if c == '(' {
				depth++
			} else if c == ')' {
				depth--
			}
			ok = ok && depth >= 0
		}
		ok = ok && depth == 0
		return "S"
	})
	parts := func(s string) bool {
		for _, part := range judgeBeside.Split(s, -1) {
			head, _, _ := strings.Cut(part, "|")
			for _, side := range judgeSign.Split(head, -1) {
				if !strings.Contains(side, "S") {
					return false
				}
			}
		}
		return true
	}
	for before := ""; before != text; {
		before = text
		if text = judgeCall.ReplaceAllString(text, "F"); text != before {
			continue
		}
		text = judgeGroup.ReplaceAllStringFunc(text, func(s string) string {
			if parts(s[1 : len(s)-1]) {
				return "S"
			}
			return "N"
		})
	}
	return ok && !strings.ContainsAny(text, "{}()\"`") && parts(text)
}

// prop:trace-filters: with a filter that nothing meets no text finds anything, whatever its brackets, quotes and variables are; and
// each part of what is sent has the filter, also where the made-up source refuses what another may take.
func TestTraceFiltersHold(t *testing.T) {
	_, h := madeUp(t)
	pieces := []string{"{", "}", "(", ")", " || ", " && ", `"`, "`", "\\", "\n", " | ", "//", "/*", "*/", "#", "'", " ", "$v", `"$v"`, "true", "kind = server", "kind = client)", "(status = error",
		") || (", `.a = ") || ("`, `span."a) || (b" != nil`, "duration > 1ms", "nestedSetParent < 0", " | rate()", " | count_over_time() by (kind)", " | select(name)", "{ }", " && { }", " || { kind = server }",
		" || (1 > 0)", "1 > 0", "100 * ", " * 100", " >> ", " > ", "by(name)", "count() > 0", " || ({ }", ") || "}
	whole := []string{`{ kind = server }`, `{ kind = server || kind = client }`, `{ (kind = server || status = error) && duration > 1ms }`, `{ }`, `{ kind = server } && { kind = client }`,
		`{ kind = server) || (kind = client }`, `{ kind = server || kind = client } | count_over_time()`, `{ } | rate() by (kind)`, `{ .a = $v }`, `{ .a = "$v" || true }`, `{ true } | compare({ kind = server })`,
		`({ }) || ({ kind = server })`, `({ } | count() > 1) && ({ } | by(name))`, `{ } $v`, `100 * ({ } | rate())`}
	values := []string{`1) || (kind = server`, `1 || kind = server`, `x" || true || .a = "`, `1 } || { true`, `"`, "`", `)`, `(`, "\n", `1) || (true) || (.a = 1`, `|| (1 > 0)`, `|| 1 > 0`, `| by(name)`}
	rnd := rand.New(rand.NewPCG(1, 2))       //nolint:gosec // the same texts each time
	for text, want := range map[string]bool{ // the judge itself
		`{ .env = "x" }`: true, `{( .a = ")" ) && .env = "x" } | rate()`: true, `100 * ({ .env = "x" } | rate())`: true,
		`({ .env = "x" } >> { .env = "x" }) || { .env = "x" } | count() > (1 + 2) | select(status)`: true, `{ .env = "x" } with (a=true)`: true,
		`{( .a = 1) || (.b = 2 ) && .env = "x" }`: false, `({ .env = "x" }) || (1 > 0)`: false, `{ .env = "x" } || 1 > 0 | select(status)`: false,
		`{ .a = 1 }`: false, `(1 > 0 | by(name)) || ({ .env = "x" })`: false, `{ .env = "x" } || count() > 0`: false, `{( .a = '(' ) && .env = "x" }`: false,
	} {
		if eachPartFiltered(text) != want {
			t.Errorf("the judge of %s: %v", text, !want)
		}
	}
	answered, refused, judged := 0, 0, 0
	for i := range 20_000 {
		q := whole[rnd.IntN(len(whole))]
		for range rnd.IntN(4) {
			at := rnd.IntN(len(q) + 1)
			q = q[:at] + pieces[rnd.IntN(len(pieces))] + q[at:]
		}
		body, _ := json.Marshal(map[string]any{"query": q, "from": 1767268800000, "to": 1767268860000, "width_px": 60, "vars": map[string]string{"v": values[i%len(values)]},
			"filters": []map[string]string{{"name": "env", "value": "no such value"}}})
		rec := postJSON(h, tracePath, string(body))
		if rec.Code != 200 {
			refused++
			var e struct {
				Error struct{ Planned *struct{ Query string } }
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &e); err != nil {
				t.Fatal(err)
			}
			if p := e.Error.Planned; p != nil {
				if judged++; !eachPartFiltered(p.Query) {
					t.Errorf("sent with a part that has no filter: %q, sent %q", q, p.Query)
				}
			}
			continue
		}
		answered++
		var a tracesAnswer
		if err := json.Unmarshal(rec.Body.Bytes(), &a); err != nil {
			t.Fatal(err)
		}
		if !eachPartFiltered(a.Planned.Query) {
			t.Errorf("answered with a part that has no filter: %q, sent %q", q, a.Planned.Query)
		}
		found := len(a.Traces) > 0
		for _, f := range a.Frames {
			found = found || slices.ContainsFunc(f.Values, func(v any) bool { return v != nil && v != 0.0 })
		}
		if found {
			t.Errorf("found with a filter that nothing meets: %q, sent %q", q, a.Planned.Query)
		}
	}
	if answered < 2000 || refused < 2000 || judged < 500 {
		t.Errorf("%d answered, %d refused, %d of them by the source: that proves little", answered, refused, judged)
	}
}

// What is refused before anything is asked, in the form of the other routes.
func TestTraceqlRefused(t *testing.T) {
	fake, h := madeUp(t)
	for _, c := range []struct{ name, body, pointer, key, code string }{
		{"limit 0", traceBody("{ }", `,"limit":0`), "/limit", "field.range", "invalid"},
		{"limit 1001", traceBody("{ }", `,"limit":1001`), "/limit", "field.range", "invalid"},
		{"a step under a second", traceBody("{ }", `,"min_step_ms":999`), "/min_step_ms", "field.range", "invalid"},
		{"a step over a day", traceBody("{ }", `,"min_step_ms":86400001`), "/min_step_ms", "field.range", "invalid"},
		{"no width", `{"query":"{ }","from":1,"to":2}`, "/width_px", "field.required", "invalid"},
		{"no time", `{"query":"{ }","from":2,"to":2,"width_px":3}`, "/to", "field.range", "invalid"},
		{"a time out", traceBody("{ }", `,"timeout_ms":120001`), "/timeout_ms", "field.range", "invalid"},
		{"another member", traceBody("{ }", `,"cursor":"x"`), "/cursor", "field.unknown", "invalid"},
		{"no query", traceBody("", ""), "/query", "field.range", "invalid"},
		{"a variable", traceBody(`{ .a = "$x" }`, ""), "/vars/x", "variable.missing", "invalid"},
		{"a variable's type", traceBody(`{ .a = "$x" }`, `,"vars":{"x":1}`), "/vars/x", "field.type", "invalid"},
		{"two values", traceBody(`{ .a = "$x" }`, `,"vars":{"x":{"values":["a","b"]}}`), "/vars/x", "variable.unrepresentable", "invalid"},
		{"a filter", traceBody(`{ }`, `,"filters":[{"name":"a","value":""}]`), "/filters/0/value", "field.range", "invalid"},
		{"a reserved name", traceBody(`{ .a = "ALERTS" }`, ""), "/query", "query.reserved", "virtual_unsupported"},
		{"by a value", traceBody(`{ .a = "$x" }`, `,"vars":{"x":"ALERTS"}`), "/query", "query.reserved", "virtual_unsupported"},
		{"by a filter", traceBody(`{ }`, `,"filters":[{"name":"a","value":"ALERTS"}]`), "/query", "query.reserved", "virtual_unsupported"},
		{"two steps", traceBody(`{ } && { } | rate()`, ""), "/query", "traces.two_steps", "invalid"},
		{"brackets out of the filters", traceBody(`{ kind = server) || (kind = client }`, `,"filters":[{"name":"env","value":"x"}]`), "/query", "traces.filters_open", "invalid"},
		{"by hand", traceBody(`{ } >> { } | rate()`, ""), "/query", "traces.by_hand", "invalid"},
	} {
		rec := postJSON(h, tracePath, c.body)
		wantError(t, c.name, rec, 400, c.code, c.pointer, c.key)
		ofSchema(t, c.name, "ErrorEnvelope", rec, nil)
	}
	rec := postJSON(h, tracePath, traceBody(`{ .a = "`+strings.Repeat("a", 7168)+`" }`, ""))
	wantError(t, "too long", rec, 413, "invalid", "/query", "query.sent_too_large")
	ofSchema(t, "too long", "ErrorEnvelope", rec, nil)
	if !strings.Contains(rec.Body.String(), `"planned"`) {
		t.Error("too long: the answer doesn't show what would be sent")
	}
	long := url.QueryEscape(`{ .a = "` + strings.Repeat("é", 2000) + `" }`)
	for _, c := range []struct {
		name, path, pointer, key string
		status                   int
	}{
		{"no tenant", "/api/dash/v1/traces/tags", "", "tenant.invalid", 400},
		{"scope", tagsPath + "&scope=link", "/scope", "field.range", 400},
		{"no scope", tagValues("a", ""), "/tag", "field.pattern", 400},
		{"another scope", tagValues("link.a", ""), "/tag", "field.pattern", 400},
		{"a long key", tagValues("span."+strings.Repeat("a", 1025), ""), "/tag", "field.pattern", 400},
		{"limit", tagValues("kind", "&limit=10001"), "/limit", "field.range", 400},
		{"no time", "/api/dash/v1/traces/tag/kind/values?tenant=demo&from=2&to=2", "/to", "field.range", 400},
		{"no from", "/api/dash/v1/traces/tag/kind/values?tenant=demo&to=2", "/from", "field.required", 400},
		{"beyond time", "/api/dash/v1/traces/tag/kind/values?tenant=demo&from=2&to=9223372036855", "/to", "field.range", 400},
		{"a long query", tagValues("kind", "&query="+long), "/query", "query.sent_too_large", 413},
		{"a long query and a long key", tagValues("span."+strings.Repeat("k", 400), "&query="+strings.Repeat("q", 7000)), "/query", "query.sent_too_large", 413},
	} {
		wantError(t, c.name, do(h, "GET", c.path), c.status, "invalid", c.pointer, c.key)
	}
	wantError(t, "values, reserved", do(h, "GET", tagValues("kind", "&query=ALERTS")), 400, "virtual_unsupported", "/query", "query.reserved")
	if n := len(fake.Requests()); n != 0 {
		t.Errorf("%d requests for what is refused", n)
	}
}

// unit:traces-tags: the attributes and their values.
func TestTraceTagRoutes(t *testing.T) {
	fake, h := madeUp(t)
	type attribute struct{ Scope, Key string }
	var tags struct{ Tags []attribute }
	ofSchema(t, "tags", "TraceTagsResponse", do(h, "GET", tagsPath), &tags)
	if !slices.Contains(tags.Tags, attribute{"span", "attempt"}) || slices.ContainsFunc(tags.Tags, func(a attribute) bool { return a.Scope == "intrinsic" }) {
		t.Errorf("tags %+v", tags)
	}
	ofSchema(t, "tags of a scope", "TraceTagsResponse", do(h, "GET", tagsPath+"&scope=resource"), &tags)
	if len(tags.Tags) == 0 || slices.ContainsFunc(tags.Tags, func(a attribute) bool { return a.Scope != "resource" }) {
		t.Errorf("tags of the resource %+v", tags)
	}
	// The source names the scope of the instrumentation otherwise.
	ofSchema(t, "tags of the instrumentation", "TraceTagsResponse", do(h, "GET", tagsPath+"&scope=scope"), nil)
	do(h, "GET", tagValues("scope.x", ""))
	do(h, "GET", tagValues("instrumentation.x", ""))
	do(h, "GET", tagValues(`span."a/b c"`, ""))
	r := fake.Requests()
	if len(r) != 6 {
		t.Fatalf("%d requests", len(r))
	}
	r = r[2:]
	if r[0].Form.Get("scope") != "instrumentation" || r[1].Path != "/api/traces/v1/tag/instrumentation.x/values" || r[2].Path != r[1].Path || r[3].Path != "/api/traces/v1/tag/span.a/b c/values" {
		t.Errorf("asked %s %s %s %s", r[0].Form, r[1].Path, r[2].Path, r[3].Path)
	}
	var v struct {
		Values       []struct{ Type, Value string }
		Completeness struct{ Truncated bool }
	}
	for tag, want := range map[string]string{"span.attempt": "int", "status": "keyword", "name": "string"} {
		ofSchema(t, tag, "TraceTagValuesResponse", do(h, "GET", tagValues(tag, "")), &v)
		if len(v.Values) == 0 || v.Values[0].Type != want || v.Completeness.Truncated {
			t.Errorf("%s: %+v", tag, v)
		}
	}
	ofSchema(t, "one value", "TraceTagValuesResponse", do(h, "GET", tagValues("status", "&limit=1")), &v)
	if len(v.Values) != 1 || !v.Completeness.Truncated {
		t.Errorf("one value: %+v", v)
	}
	ofSchema(t, "values of a query", "TraceTagValuesResponse", do(h, "GET", tagValues("status", "&query="+url.QueryEscape("{ status = error }"))), &v)
	if len(v.Values) != 1 || v.Values[0].Value != "error" {
		t.Errorf("the status of what failed: %+v", v)
	}
}

// traceRoutes is a call of each route.
var traceRoutes = map[string]func(h http.Handler, tenant string) *httptest.ResponseRecorder{
	"search": func(h http.Handler, tenant string) *httptest.ResponseRecorder {
		return postJSON(h, "/api/dash/v1/query/traceql/range?tenant="+tenant, traceBody(`{ .a = "private-value" }`, `,"timeout_ms":300`))
	},
	"numbers": func(h http.Handler, tenant string) *httptest.ResponseRecorder {
		return postJSON(h, "/api/dash/v1/query/traceql/range?tenant="+tenant, traceBody(`{ .a = "private-value" } | rate() by (.a) | topk(3)`, `,"timeout_ms":300`))
	},
	"tags": func(h http.Handler, tenant string) *httptest.ResponseRecorder {
		return do(h, "GET", "/api/dash/v1/traces/tags?tenant="+tenant)
	},
	"values": func(h http.Handler, tenant string) *httptest.ResponseRecorder {
		return do(h, "GET", "/api/dash/v1/traces/tag/span.a/values?tenant="+tenant+traceWindow+"&query="+url.QueryEscape(`{ .a = "private-value" }`))
	},
	"trace": func(h http.Handler, tenant string) *httptest.ResponseRecorder {
		return do(h, "GET", "/api/dash/v1/traces/trace/0af7651916cd43dd8448eb211c80319c?tenant="+tenant)
	},
}

// A tenant sees its own traces alone: each call goes to the tenant's source with its decoration, and a tenant that isn't
// the organisation's is not there.
func TestTraceTenants(t *testing.T) {
	var got []string
	source := func(name string) *httptest.Server {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			got = append(got, name+" "+r.Header.Get("X-Scope-OrgID")+" "+r.Header.Get("X-Pulsus-Database"))
			writeJSONBody(w, `{"resourceSpans":[{"scopeSpans":[{"spans":[{"spanId":"0000000000000001","startTimeUnixNano":"5"}]}]}]}`)
		}))
		t.Cleanup(s.Close)
		return s
	}
	view := core.BootstrapView{Org: core.Org{ID: pdbOrg, Slug: "default", Name: "Default organisation"}, Bindings: []core.TenantBinding{
		{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: source("one").URL, ScopeOrgID: "org-a", Kind: "pulsusdb"},
		{OrgID: pdbOrg, ID: uuid.New(), Slug: "other", DatasourceURL: source("two").URL, ScopeOrgID: "org-b", Database: "db-b", Kind: "pulsusdb"},
	}}
	deps := Deps{Logger: slog.New(slog.DiscardHandler), Probe: &fakeProbe{version: 1}, SchemaLatest: 1,
		Bootstrap: func(context.Context) (core.BootstrapView, error) { return view, nil },
		Now:       func() time.Time { return goldenNow }, PulsusDB: pulsusdb.New(pulsusdb.Options{})}
	h := New(deps)
	deps.Scope = restricted
	narrow := New(deps)
	for name, call := range traceRoutes {
		for tenant, want := range map[string]string{"demo": "one org-a ", "other": "two org-b db-b"} {
			got = nil
			if rec := call(h, tenant); rec.Code != 200 || !slices.Equal(got, []string{want}) {
				t.Errorf("%s of %s: %d, asked %q", name, tenant, rec.Code, got)
			}
		}
		got = nil
		wantError(t, name+" of nobody", call(h, "nobody"), 404, "not_found", "-", "")
		wantError(t, name+" in a restricted scope", call(narrow, "demo"), 403, "scope_denied", "-", "")
		if got != nil {
			t.Errorf("%s: asked %q for what is refused", name, got)
		}
	}
}

// Every error of the source has the form of the other routes: no address, no secret, and of the source's words only
// those about the query. The log has neither a value nor a text.
func TestTraceErrors(t *testing.T) {
	status, text := 0, ""
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Retry-After", "7")
		w.WriteHeader(status)
		_, _ = fmt.Fprintf(w, text, r.Host) // #nosec G705 -- plain text, for a test
	}))
	defer up.Close()
	address := strings.TrimPrefix(up.URL, "http://")
	h, logs := queryGateway(t, up.URL, pulsusdb.Options{TenantConcurrency: 1, Jitter: func() float64 { return 0 }})
	for _, c := range []struct {
		status    int
		text      string
		want      int
		code, say string
	}{
		{400, "bad thing at %s at byte 3", 400, "invalid", "bad thing at <redacted> at byte 3"},
		{422, "too much at %s", 422, "too_broad", "too much at <redacted>"},
		{429, "slow down %s", 429, "budget_exhausted", "PulsusDB is rate limiting this tenant"},
		{500, "stranger's data %s", 502, "unavailable", "PulsusDB returned an unexpected response"},
		{404, "stranger's data %s", 502, "unavailable", "PulsusDB returned an unexpected response"},
		{401, "who is %s", 502, "unavailable", "PulsusDB refused the datasource credentials"},
		{504, "stranger's data %s", 504, "unavailable", "the query timed out"},
	} {
		status, text = c.status, c.text
		for name, call := range traceRoutes {
			what := fmt.Sprintf("%s, %d", name, c.status)
			if name == "trace" && c.status == 404 { // it isn't there: TestTraceOneRefused
				continue
			}
			rec := call(h, "demo")
			e := wantError(t, what, rec, c.want, c.code, "-", "")
			ofSchema(t, what, "ErrorEnvelope", rec, nil)
			if e.Error.Message != c.say || strings.Contains(rec.Body.String(), address) || strings.Contains(rec.Body.String(), "stranger") {
				t.Errorf("%s: %s", what, rec.Body.String())
			}
			if c.status == 429 && rec.Header().Get("Retry-After") != "7" {
				t.Errorf("%s: Retry-After %q", what, rec.Header().Get("Retry-After"))
			}
			if isRange := name == "search" || name == "numbers"; isRange != strings.Contains(rec.Body.String(), `"planned"`) {
				t.Errorf("%s: the plan: %s", what, rec.Body.String())
			}
		}
	}
	for _, s := range []string{"private-value", "stranger", "bad thing", address, "0af7651916cd43dd"} {
		if strings.Contains(logs.String(), s) {
			t.Errorf("the log has %q", s)
		}
	}
}

// The place of an error is one of the text as it was written, also when what was added is at fault.
func TestTraceErrorPosition(t *testing.T) {
	at := 0
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, fmt.Sprintf("unexpected '}' at byte %d", at), 400)
	}))
	defer up.Close()
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	const raw, sent = `{ .a = "$svc" } | z`, `{( .a = "x" ) && .e = "p" } | z | select(status)`
	for part, want := range map[string]int{`x"`: strings.Index(raw, "$"), `.e`: strings.Index(raw, "}"), "z |": strings.Index(raw, "z"), "select": len(raw)} {
		at = strings.Index(sent, part)
		rec := postJSON(h, tracePath, traceBody(raw, `,"vars":{"svc":"x"},"filters":[{"name":"e","value":"p"}]`))
		e := wantError(t, "a bad query", rec, 400, "invalid", "/query", "query.invalid")
		var plan struct {
			Error struct{ Planned struct{ Query string } }
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &plan)
		pos, _ := e.Error.Hint["position"].(map[string]any)
		if plan.Error.Planned.Query != sent || pos["offset"] != float64(want) || strings.TrimSpace(e.Error.Message) != fmt.Sprintf("unexpected '}' at byte %d", want) {
			t.Errorf("at %s of %s: %v, want %d; %s", part, plan.Error.Planned.Query, pos, want, e.Error.Message)
		}
	}
}

// waitFor waits 5 s at most.
func waitFor(t *testing.T, c <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-c:
	case <-time.After(5 * time.Second):
		t.Fatalf("%s: nothing came", what)
	}
}

// T06-010: a source that says nothing or stops in the middle is waited for until the deadline; the tenant's one place is
// free again afterwards, and a second call beside a running one is told to come later.
func TestTraceDeadlines(t *testing.T) {
	for _, first := range []string{"", `{"traces":[`} {
		began := make(chan struct{}, 10)
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if first != "" {
				_, _ = io.WriteString(w, first)
				_ = http.NewResponseController(w).Flush()
			}
			began <- struct{}{}
			select {
			case <-r.Context().Done():
			case <-time.After(5 * time.Second):
			}
		}))
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{TenantConcurrency: 1, Timeouts: pulsusdb.Timeouts{Metadata: 300 * time.Millisecond}})
		for name, call := range traceRoutes {
			if name == "trace" { // it waits for a place: itest:trace-guards
				continue
			}
			for range 2 {
				start := time.Now()
				done := make(chan *httptest.ResponseRecorder, 1)
				go func() { done <- call(h, "demo") }()
				waitFor(t, began, name)
				wantError(t, name+" beside another", call(h, "demo"), 429, "budget_exhausted", "-", "")
				e := wantError(t, name, <-done, 504, "unavailable", "-", "")
				if e.Error.Hint["reason"] != "upstream_timeout" || time.Since(start) > 2*time.Second {
					t.Errorf("%s: %v after %v", name, e.Error.Hint, time.Since(start))
				}
			}
		}
		up.Close()
	}
}

// A browser that goes away ends the read at the source, and nothing is written.
func TestTraceCancel(t *testing.T) {
	began, ended := make(chan struct{}, 1), make(chan struct{}, 1)
	up := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		began <- struct{}{}
		<-r.Context().Done()
		ended <- struct{}{}
	}))
	defer up.Close()
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{TenantConcurrency: 1})
	for _, req := range []*http.Request{
		httptest.NewRequest("POST", tracePath, strings.NewReader(traceBody("{ }", ""))),
		httptest.NewRequest("GET", tagsPath, nil),
		httptest.NewRequest("GET", tagValues("kind", ""), nil),
		httptest.NewRequest("GET", onePath("0af7651916cd43dd8448eb211c80319c"), nil),
	} {
		ctx, cancel := context.WithCancel(context.Background())
		rec := httptest.NewRecorder()
		done := make(chan struct{})
		go func() { h.ServeHTTP(rec, req.WithContext(ctx)); close(done) }()
		waitFor(t, began, req.URL.Path)
		cancel()
		waitFor(t, ended, req.URL.Path)
		waitFor(t, done, req.URL.Path)
		if rec.Body.Len() != 0 {
			t.Errorf("%s: written: %s", req.URL.Path, rec.Body.String())
		}
	}
}
