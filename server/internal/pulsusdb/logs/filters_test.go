package logs

import (
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

var envProd = []labelfilter.Filter{{Name: "env", Value: "prod"}}

// unit:planner-filters (#193): every stream selector gains the matchers, values escaped.
func TestPlanFilters(t *testing.T) {
	cases := []struct {
		name, query string
		fs          []labelfilter.Filter
		want        string
	}{
		{"one", `{app="a"}`, envProd, `{app="a",env="prod"}`},
		{"line filter brace", `{app="a"} |= "x{y}"`, envProd, `{app="a",env="prod"} |= "x{y}"`},
		{"line format", "{app=\"a\"} | line_format `{{.msg}}`", envProd, "{app=\"a\",env=\"prod\"} | line_format `{{.msg}}`"},
		{"metric", `sum by (level) (count_over_time({app="a"}[5m]))`, envProd, `sum by (level) (count_over_time({app="a",env="prod"}[5m]))`},
		{"every selector", `sum(rate({a="1"}[1m])) / sum(rate({b="2"}[1m]))`, envProd, `sum(rate({a="1",env="prod"}[1m])) / sum(rate({b="2",env="prod"}[1m]))`},
		{"trailing comma", `{a="1",}`, envProd, `{a="1",env="prod"}`},
		{"empty", `{}`, envProd, `{env="prod"}`},
		{"brace in a value", `{a="}"}`, envProd, `{a="}",env="prod"}`},
		{"two", `{a="1"}`, []labelfilter.Filter{{Name: "env", Value: "prod"}, {Name: "job", Value: "shop/web"}}, `{a="1",env="prod",job="shop/web"}`},
		{"escaped", `{a="1"}`, []labelfilter.Filter{{Name: "env", Value: "a\"b\\c\nd"}}, `{a="1",env="a\"b\\c\nd"}`},
		{"dotted name", `{a="1"}`, []labelfilter.Filter{{Name: "service.name", Value: "x"}}, `{a="1","service.name"="x"}`},
		{"unclosed", `{a="1"`, envProd, `{a="1"`},
		{"none", `{a="1"}`, nil, `{a="1"}`},
	}
	for _, c := range cases {
		got, err := Plan(Inputs{Query: c.query, Kind: KindRange, StepMs: 1000, Filters: c.fs})
		if err != nil {
			t.Errorf("%s: %v %+v", c.name, err, err.Fields)
			continue
		}
		if got.Query != c.want {
			t.Errorf("%s: Query %q, want %q", c.name, got.Query, c.want)
		}
		if got.Expanded != c.query {
			t.Errorf("%s: Expanded %q, want %q", c.name, got.Expanded, c.query)
		}
		if got.Bytes != len(got.Query) {
			t.Errorf("%s: Bytes %d", c.name, got.Bytes)
		}
	}
}

// The volume template wraps the filtered text; positions map an inserted byte to its insertion point.
func TestPlanFiltersVolume(t *testing.T) {
	got, err := Plan(Inputs{Query: `{app="a"}`, Kind: KindVolume, StepMs: 1000, Filters: envProd})
	if err != nil {
		t.Fatalf("%v", err)
	}
	want := volumePrefix + `{app="a",env="prod"}` + volumeSuffix(1000)
	if got.Query != want {
		t.Errorf("Query %q, want %q", got.Query, want)
	}
	n := len(volumePrefix)
	for _, p := range []struct{ sent, raw int }{{n, 0}, {n + 8, 8}, {n + 9, 8}, {n + 19, 8}} {
		if r, ok := got.ToSource(p.sent); !ok || r != p.raw {
			t.Errorf("ToSource(%d) = %d %v, want %d", p.sent, r, ok, p.raw)
		}
	}
	if len(got.Class.Selectors) != 1 || got.Class.Selectors[0].From != n {
		t.Errorf("Class %+v", got.Class)
	}
}

func TestPrepareChecksFilters(t *testing.T) {
	_, err := Prepare(Inputs{Query: `{a="1"}`, Kind: KindRange, StepMs: 1000, Filters: []labelfilter.Filter{{Name: "a", Value: ""}}})
	if err == nil || err.Kind != ErrInput || len(err.Fields) != 1 || err.Fields[0].Pointer != "/filters/0/value" {
		t.Errorf("Prepare: %+v, want /filters/0/value", err)
	}
}
