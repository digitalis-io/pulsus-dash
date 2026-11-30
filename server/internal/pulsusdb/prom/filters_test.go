package prom

import (
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

var envProd = []labelfilter.Filter{{Name: "env", Value: "prod"}}

func planFiltered(t *testing.T, q string, fs []labelfilter.Filter, rate bool) (Planned, *PlanError) {
	t.Helper()
	return Plan(Inputs{Query: q, Kind: KindRange, Rate: rate, StepMs: 15_000, Filters: fs}, nil)
}

// unit:planner-filters (#193): every selector gains the matchers, values escaped.
func TestPlanFilters(t *testing.T) {
	two := []labelfilter.Filter{{Name: "env", Value: "prod"}, {Name: "job", Value: "shop/web"}}
	cases := []struct {
		name, query string
		fs          []labelfilter.Filter
		want        string
	}{
		{"bare", "up", envProd, `up{env="prod"}`},
		{"braced", `up{job="a"}`, envProd, `up{job="a",env="prod"}`},
		{"empty braces", `up{}`, envProd, `up{env="prod"}`},
		{"trailing comma", `up{job="a",}`, envProd, `up{job="a",env="prod"}`},
		{"space before brace", `up {job="a"}`, envProd, `up {job="a",env="prod"}`},
		{"brace in a value", `up{job="{x}"}`, envProd, `up{job="{x}",env="prod"}`},
		{"comment before brace", "up{job=\"a\" # c\n}", envProd, "up{job=\"a\" # c\n,env=\"prod\"}"},
		{"matrix", `rate(http_requests_total[5m])`, envProd, `rate(http_requests_total{env="prod"}[5m])`},
		{"offset", `up offset 5m`, envProd, `up{env="prod"} offset 5m`},
		{"at", `up @ 100`, envProd, `up{env="prod"} @ 100`},
		{"name matcher", `{__name__="up"}`, envProd, `{__name__="up",env="prod"}`},
		{"every selector", `sum by (job) (a) / on(job) b{x="1"}`, envProd, `sum by (job) (a{env="prod"}) / on(job) b{x="1",env="prod"}`},
		{"subquery", `max_over_time(up[10m:1m])`, envProd, `max_over_time(up{env="prod"}[10m:1m])`},
		{"two filters", "up", two, `up{env="prod",job="shop/web"}`},
		{"clash kept", `up{env="dev"}`, envProd, `up{env="dev",env="prod"}`},
		{"escaped", "up", []labelfilter.Filter{{Name: "env", Value: "a\"b\\c\nd" + replacementRune}}, `up{env="a\"b\\c\nd` + "\\ufffd" + `"}`},
		{"dotted name", "up", []labelfilter.Filter{{Name: "service.name", Value: "x"}}, `up{"service.name"="x"}`},
		{"number", "1 + 1", envProd, "1 + 1"},
		{"none", `up{job="a"}`, nil, `up{job="a"}`},
	}
	for _, c := range cases {
		got, err := planFiltered(t, c.query, c.fs, false)
		if err != nil {
			t.Errorf("%s: %v %+v", c.name, err, err.Fields)
			continue
		}
		if got.Query != c.want {
			t.Errorf("%s: Query %q, want %q", c.name, got.Query, c.want)
		}
		if got.Expanded != c.query {
			t.Errorf("%s: Expanded %q, want the substituted text %q", c.name, got.Expanded, c.query)
		}
		if got.Bytes != len(got.Query) {
			t.Errorf("%s: Bytes %d, want %d", c.name, got.Bytes, len(got.Query))
		}
		if ShapeOf(got.Query).ValueType == ValueUnknown {
			t.Errorf("%s: the filtered text %q does not parse", c.name, got.Query)
		}
	}
}

// The rate rewrite wraps the filtered selector; Expanded stays the substituted text.
func TestPlanFiltersRate(t *testing.T) {
	got, err := planFiltered(t, "http_requests_total", envProd, true)
	if err != nil {
		t.Fatalf("%v", err)
	}
	if want := `rate(http_requests_total{env="prod"}[1m])`; got.Query != want || !got.RateApplied {
		t.Errorf("Query %q (rate %v), want %q", got.Query, got.RateApplied, want)
	}
	if got.Expanded != "http_requests_total" {
		t.Errorf("Expanded %q", got.Expanded)
	}
}

// Positions of the sent text map to the raw text: an inserted byte to its insertion point.
func TestPlanFiltersToSource(t *testing.T) {
	got, err := planFiltered(t, `a + b{x="1"}`, envProd, false)
	if err != nil {
		t.Fatalf("%v", err)
	}
	// a{env="prod"} + b{x="1",env="prod"}
	pairs := []struct{ sent, raw int }{{0, 0}, {1, 1}, {5, 1}, {13, 1}, {14, 2}, {16, 4}, {22, 10}, {23, 11}, {33, 11}, {34, 11}, {35, 12}}
	for _, p := range pairs {
		r, ok := got.ToSource(p.sent)
		if !ok || r != p.raw {
			t.Errorf("ToSource(%d) = %d %v, want %d (sent %q)", p.sent, r, ok, p.raw, got.Query)
		}
	}
}

// A text the parser cannot read is refused with filters (never sent unfiltered), and planned
// as before without them.
func TestPlanFiltersUnparsable(t *testing.T) {
	_, err := planFiltered(t, `up{`, envProd, false)
	if err == nil {
		t.Fatal("planned, want a refusal")
	}
	want := []FieldError{{Pointer: "/filters", MessageKey: "query.invalid"}}
	if err.Kind != ErrInput || err.Message != "label filters need a query the planner can parse" || len(err.Fields) != 1 || err.Fields[0] != want[0] {
		t.Errorf("error %d %q %+v", err.Kind, err.Message, err.Fields)
	}
	if _, err := planFiltered(t, `up{`, nil, false); err != nil {
		t.Errorf("without filters: %v", err)
	}
}

// The filters are checked with the inputs (row 5b), before any I/O.
func TestPrepareChecksFilters(t *testing.T) {
	_, err := Prepare(Inputs{Query: "up", Kind: KindRange, StepMs: 15_000, Filters: []labelfilter.Filter{{Name: "a-b", Value: "v"}}})
	if err == nil || err.Kind != ErrInput || len(err.Fields) != 1 || err.Fields[0].Pointer != "/filters/0/name" {
		t.Errorf("Prepare: %+v, want /filters/0/name", err)
	}
}

// Code review r1: the processing cap counts the two braces a bare selector gains. 10 000 bare
// selectors each gain `{env="<192 bytes>"}` (200 bytes); the text is padded so the filtered text
// is exactly MaxExpandedBytes (accepted) or one byte over (capped).
func TestApplyFiltersCapBoundary(t *testing.T) {
	const n = 10_000
	fs := []labelfilter.Filter{{Name: "env", Value: strings.Repeat("v", 192)}}
	base := strings.Repeat("a+", n-1) + "a"
	for _, c := range []struct {
		pad    int
		capped bool
	}{{77_153, false}, {77_154, true}} {
		text := base + strings.Repeat(" ", c.pad)
		out, _, ok, capped := applyFilters(text, fs)
		if !ok || capped != c.capped {
			t.Fatalf("pad %d: ok %v capped %v, want capped %v", c.pad, ok, capped, c.capped)
		}
		if !capped && len(out) != MaxExpandedBytes {
			t.Errorf("pad %d: %d bytes, want %d", c.pad, len(out), MaxExpandedBytes)
		}
	}
}
