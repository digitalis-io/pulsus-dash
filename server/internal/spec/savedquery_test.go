package spec

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
)

// unit:saved-query-spec (SRF-083, T11-028): each refusal with its pointer and key, and what is let through.
func TestSavedQuerySpec(t *testing.T) {
	const invalid = "savedQueries.schema.invalid"
	prom := func(rest string) string {
		return `{"lang":"promql","queries":[{"ref":"A","text":"up"}]` + rest + `}`
	}
	logs := func(rest string) string {
		return `{"lang":"logql","queries":[{"ref":"A","text":"{a=\"b\"}"}]` + rest + `}`
	}
	traces := func(rest string) string {
		return `{"lang":"traceql","queries":[{"ref":"A","text":"{ status = error }"}]` + rest + `}`
	}
	queries := func(lang, list string) string { return `{"lang":"` + lang + `","queries":[` + list + `]}` }
	texts := func(a, b int) string {
		return queries("promql", fmt.Sprintf(`{"ref":"A","text":%q},{"ref":"B","text":%q}`, strings.Repeat("a", a), strings.Repeat("é", b/2)+strings.Repeat("b", b%2)))
	}
	filters := func(n int) string {
		var out []string
		for i := range n {
			out = append(out, fmt.Sprintf(`{"name":"l%d","value":"v"}`, i))
		}
		return `,"filters":[` + strings.Join(out, ",") + `]`
	}
	for _, x := range []struct{ name, raw, want string }{
		{"the least", prom(""), ""},
		{"all of PromQL", `{"lang":"promql","queries":[{"ref":"A","text":"up","rate":false},{"ref":"C","text":"x","hidden":true},{"ref":"F","text":"sum("}],
			"filters":[{"name":"env","value":"prod"},{"name":"service.name","value":"a"}],"chart":{"vis":"bars","rankBy":"p95","shown":"top20","compare":"1d","limit":0}}`, ""},
		{"all of LogQL", logs(`,"filters":[],"lines":{"order":"oldest","dedupe":"signature","view":"patterns","baseline":"1d"}`), ""},
		{"the least of TraceQL", traces(""), ""},
		{"all of TraceQL", traces(`,"traces":{"by":"resource.service.name"}`), ""},
		{"empty objects", prom(`,"chart":{}`), ""},
		{"an empty object of TraceQL", traces(`,"traces":{}`), ""},
		{"no JSON", `{`, " " + invalid},
		{"no object", `[]`, " " + invalid},
		{"two values", prom("") + `{}`, " " + invalid},
		{"no language", `{"queries":[{"ref":"A","text":"up"}]}`, "/lang " + invalid},
		{"another language", queries("sql", `{"ref":"A","text":"up"}`), "/lang " + invalid},
		{"a language in capitals", queries("PromQL", `{"ref":"A","text":"up"}`), "/lang " + invalid},
		{"an unknown member", prom(`,"time":{}`), "/time " + invalid},
		{"a member in another case", prom(`,"Chart":{}`), "/Chart " + invalid},
		{"a member twice", prom(`,"chart":{},"chart":{}`), "/chart " + invalid},
		{"null", prom(`,"chart":null`), "/chart " + invalid},
		{"no queries", `{"lang":"promql"}`, "/queries " + invalid},
		{"none", queries("promql", ""), "/queries " + invalid},
		{"seven", queries("promql", strings.TrimSuffix(strings.Repeat(`{"ref":"A","text":"up"},`, 7), ",")), "/queries " + invalid},
		{"two of LogQL", queries("logql", `{"ref":"A","text":"x"},{"ref":"B","text":"x"}`), "/queries " + invalid},
		{"LogQL B", queries("logql", `{"ref":"B","text":"x"}`), "/queries/0/ref " + invalid},
		{"a ref G", queries("promql", `{"ref":"G","text":"x"}`), "/queries/0/ref " + invalid},
		{"no ref", queries("promql", `{"ref":"","text":"x"}`), "/queries/0/ref " + invalid},
		{"two letters", queries("promql", `{"ref":"AB","text":"x"}`), "/queries/0/ref " + invalid},
		{"a ref twice", queries("promql", `{"ref":"A","text":"x"},{"ref":"A","text":"x"}`), "/queries/1/ref " + invalid},
		{"refs down", queries("promql", `{"ref":"B","text":"x"},{"ref":"A","text":"x"}`), "/queries/1/ref " + invalid},
		{"a member of a query", queries("promql", `{"ref":"A","text":"x","legend":"y"}`), "/queries/0/legend " + invalid},
		{"no text", queries("promql", `{"ref":"A"}`), "/queries/0/text " + invalid},
		{"a number as text", queries("promql", `{"ref":"A","text":1}`), "/queries/0/text " + invalid},
		{"a blank text", queries("promql", `{"ref":"A","text":"x"},{"ref":"B","text":" \n"}`), "/queries/1/text savedQueries.text.required"},
		{"U+0000 in a text", queries("promql", `{"ref":"A","text":"x\u0000"}`), "/queries/0/text savedQueries.text.invalid"},
		{"65,536 bytes", texts(65_000, 536), ""},
		{"65,537 bytes", texts(65_000, 537), "/queries savedQueries.text.tooLong"},
		{"two of TraceQL", queries("traceql", `{"ref":"A","text":"x"},{"ref":"B","text":"x"}`), "/queries " + invalid},
		{"TraceQL B", queries("traceql", `{"ref":"B","text":"x"}`), "/queries/0/ref " + invalid},
		{"rate of TraceQL", queries("traceql", `{"ref":"A","text":"x","rate":true}`), "/queries/0/rate " + invalid},
		{"hidden TraceQL", queries("traceql", `{"ref":"A","text":"x","hidden":false}`), "/queries/0/hidden " + invalid},
		{"filters of TraceQL", traces(filters(1)), "/filters " + invalid},
		{"no filters of TraceQL", traces(`,"filters":[]`), "/filters " + invalid},
		{"a chart of TraceQL", traces(`,"chart":{}`), "/chart " + invalid},
		{"lines of TraceQL", traces(`,"lines":{}`), "/lines " + invalid},
		{"traces of PromQL", prom(`,"traces":{}`), "/traces " + invalid},
		{"traces of LogQL", logs(`,"traces":{"by":"name"}`), "/traces " + invalid},
		{"a selection", traces(`,"traces":{"sel":"1,2,3,4"}`), "/traces/sel " + invalid},
		{"a number as by", traces(`,"traces":{"by":1}`), "/traces/by " + invalid},
		{"rate of LogQL", queries("logql", `{"ref":"A","text":"x","rate":true}`), "/queries/0/rate " + invalid},
		{"hidden LogQL", queries("logql", `{"ref":"A","text":"x","hidden":false}`), "/queries/0/hidden " + invalid},
		{"20 filters", prom(filters(20)), ""},
		{"21 filters", prom(filters(21)), "/filters " + invalid},
		{"a filter's name", prom(`,"filters":[{"name":"a-b","value":"v"}]`), "/filters/0/name " + invalid},
		{"a filter's value", prom(`,"filters":[{"name":"a","value":""}]`), "/filters/0/value " + invalid},
		{"a filter's member", prom(`,"filters":[{"name":"a","value":"v","op":"!="}]`), "/filters/0/op " + invalid},
		{"a filter twice", prom(`,"filters":[{"name":"a","value":"v"},{"name":"b","value":"v"},{"name":"a","value":"w"}]`), "/filters/2/name savedQueries.filters.repeated"},
		{"U+0000 in a filter", logs(`,"filters":[{"name":"a","value":"v\u0000"}]`), "/filters/0/value savedQueries.filters.invalid"},
		{"a chart of LogQL", logs(`,"chart":{}`), "/chart " + invalid},
		{"lines of PromQL", prom(`,"lines":{}`), "/lines " + invalid},
		{"the usual kind", prom(`,"chart":{"vis":"auto"}`), "/chart/vis " + invalid},
		{"a kind of boards alone", prom(`,"chart":{"vis":"geomap"}`), "/chart/vis " + invalid},
		{"a rank", prom(`,"chart":{"rankBy":"median"}`), "/chart/rankBy " + invalid},
		{"how many show", prom(`,"chart":{"shown":"10"}`), "/chart/shown " + invalid},
		{"all of them", prom(`,"chart":{"shown":"all"}`), ""},
		{"a rank for each step", prom(`,"chart":{"rankBy":"step"}`), ""},
		{"a limit in words", prom(`,"chart":{"limit":"9"}`), "/chart/limit " + invalid},
		{"an endless limit", prom(`,"chart":{"limit":1e400}`), "/chart/limit " + invalid},
		{"an order", logs(`,"lines":{"order":"forward"}`), "/lines/order " + invalid},
		{"a dedupe", logs(`,"lines":{"dedupe":"off"}`), "/lines/dedupe " + invalid},
		{"a view", logs(`,"lines":{"view":"lines"}`), "/lines/view " + invalid},
		{"a baseline", logs(`,"lines":{"baseline":"7d"}`), "/lines/baseline " + invalid},
	} {
		got := ""
		if _, p := ParseSavedQuery([]byte(x.raw)); p != nil {
			got = p.Pointer + " " + p.MessageKey
		}
		if got != x.want {
			t.Errorf("%s: %q, want %q", x.name, got, x.want)
		}
	}
	// As agoMs of the page has it.
	for text, ok := range map[string]bool{"1s": true, "1h30m": true, "5y": true, "1000ms": true, "1d1d": true, "007s": true, "1m1ms": true, "999ms": false, "6y": false, "5y1ms": false,
		"1d x": false, " 1d": false, "1d\n": false, "": false, "0s": false, "1.5h": false, "-1d": false, "1D": false, "1": false, strings.Repeat("9", 400) + "d": false,
		strings.Repeat("0", 62) + "1d": true, strings.Repeat("0", 63) + "1d": false} {
		b, _ := json.Marshal(text)
		_, p := ParseSavedQuery([]byte(prom(`,"chart":{"compare":` + string(b) + `}`)))
		if (p == nil) != ok || p != nil && *p != (FieldError{"/chart/compare", "savedQueries.compare.invalid"}) {
			t.Errorf("compare %.20q: %+v", text, p)
		}
	}
}

// What a list of traces is by: an attribute that steps are told apart by, as TraceQL writes it.
func TestSavedQueryBy(t *testing.T) {
	for by, ok := range map[string]bool{"name": true, "kind": true, "status": true, "resource.service.name": true, "span.http-route": true, "event.a/b": true, "instrumentation.name": true,
		`resource."a b"`: true, `span."a\"b\\"`: true, `span."\x24x"`: true, `span."日本"`: true, "span." + strings.Repeat("k", 1024): true, "span." + strings.Repeat("k", 1025): false,
		"": false, " ": false, "duration": false, "trace:id": false, ".service.name": false, "scope.name": false, "parent.a": false, "span.": false, `span.""`: false, "span.a b": false,
		"span.1a": false, " name": false, "name ": false, "name\n": false, `span."a`: false, `span."a"b"`: false, `span."\q"`: false, "span.`a`": false, "span.'a'": false,
		"span.a\x00": false, "span.\"a\x00\"": false, "name, kind": false} {
		b, err := json.Marshal(by)
		if err != nil {
			t.Fatal(err)
		}
		_, p := ParseSavedQuery([]byte(`{"lang":"traceql","queries":[{"ref":"A","text":"{ }"}],"traces":{"by":` + string(b) + `}}`))
		if (p == nil) != ok || p != nil && *p != (FieldError{"/traces/by", SavedQueryInvalid}) {
			t.Errorf("by %.40q: %+v", by, p)
		}
	}
}

// What was stored reads as it was sent: the same canonical form, whatever the order and the notation of numbers.
func TestSavedQueryCanonical(t *testing.T) {
	form := func(raw string) string {
		q, p := ParseSavedQuery([]byte(raw))
		if p != nil {
			t.Fatalf("%s: %+v", raw, *p)
		}
		b, err := Canonical(q)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	for limit, want := range map[string]string{"90.0": "90", "9e1": "90", "-0": "0", "0": "0", "-1.5": "-1.5", "1e21": "1e+21", "1000000000000000000000": "1e+21"} {
		got := form(`{"queries":[{"text":"a < b","ref":"A"}],"chart":{"limit":` + limit + `},"lang":"promql"}`)
		if full := `{"chart":{"limit":` + want + `},"lang":"promql","queries":[{"ref":"A","text":"a < b"}]}`; got != full {
			t.Errorf("limit %s: %s, want %s", limit, got, full)
		}
	}
	q, err := StoredSavedQuery([]byte(`{"lang": "logql", "queries": [{"ref": "A", "text": "x"}], "later": 1}`))
	if err != nil || q.Lang != "logql" || q.Queries[0].Text != "x" {
		t.Errorf("a stored one with a member of a later release: %+v, %v", q, err)
	}
}

// The examples that the client and the schema of the API are tested with too (api/fixtures/saved-queries).
func TestSavedQueryExamples(t *testing.T) {
	b, err := os.ReadFile("../../../api/fixtures/saved-queries/specs.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Accepted, Refused []struct {
			Name, Pointer, Key string
			Spec               json.RawMessage
		}
	}
	if err := json.Unmarshal(b, &file); err != nil || len(file.Accepted) == 0 || len(file.Refused) == 0 {
		t.Fatal(err, "no examples")
	}
	for _, x := range append(file.Accepted, file.Refused...) {
		got := FieldError{}
		if _, p := ParseSavedQuery(x.Spec); p != nil {
			got = *p
		}
		if want := (FieldError{x.Pointer, x.Key}); got != want {
			t.Errorf("%s: %+v, want %+v", x.Name, got, want)
		}
	}
}
