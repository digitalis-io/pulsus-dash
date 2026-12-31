package traces

import (
	"fmt"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

func plan(t *testing.T, in Inputs) Planned {
	t.Helper()
	if in.StepMs == 0 {
		in.StepMs = 60_000
	}
	p, pe := Plan(in)
	if pe != nil {
		t.Fatalf("%s: refused: %v %+v", in.Query, pe, pe.Fields)
	}
	return p
}

// refusal plans in and answers the first field of its refusal, as pointer and key.
func refusal(t *testing.T, in Inputs) (string, *PlanError) {
	t.Helper()
	in.StepMs = 60_000
	p, pe := Plan(in)
	if pe == nil {
		t.Errorf("%.80s: planned %.80q", in.Query, p.Query)
		return "", nil
	}
	if len(pe.Fields) == 0 {
		t.Errorf("%.80s: a refusal without a field: %v", in.Query, pe)
		return "", pe
	}
	return pe.Fields[0].Pointer + " " + pe.Fields[0].MessageKey, pe
}

// unit:traces-plan (T06-029): what is sent. A search asks for the status of its steps, numbers are sent as written.
func TestPlanSent(t *testing.T) {
	lit := func(s string) map[string]vars.Value { return map[string]vars.Value{"v": vars.Literal(s)} }
	for _, c := range []struct {
		name string
		in   Inputs
		want string
	}{
		{"a search", Inputs{Query: `{ status = error }`}, `{ status = error } | select(status)`},
		{"a search with a pipeline", Inputs{Query: `{ } | count() > 2 | select(name)`}, `{ } | count() > 2 | select(name) | select(status)`},
		{"two steps of one request", Inputs{Query: `{ .a = 1 } && { .b = 2 }`}, `{ .a = 1 } && { .b = 2 } | select(status)`},
		{"steps by hand", Inputs{Query: `{ .a = 1 } >> { .b = 2 }`}, `{ .a = 1 } >> { .b = 2 } | select(status)`},
		{"the status is selected already", Inputs{Query: `{ } | select(status, name)`}, `{ } | select(status, name)`},
		{"another attribute is called so", Inputs{Query: `{ } | select(span.status)`}, `{ } | select(span.status)`},
		{"nothing can follow a hint", Inputs{Query: `{ } with (most_recent=true)`}, `{ } with (most_recent=true)`},
		{"numbers", Inputs{Query: `{ } | rate() by (span.x)`}, `{ } | rate() by (span.x)`},
		{"a variable", Inputs{Query: `{ .a = "$v" } | rate()`, Vars: lit("x")}, `{ .a = "x" } | rate()`},
		{"the step and the window", Inputs{Query: `{ } | rate() | $__interval $__rate_interval $__range $__range_s $__range_ms`, RangeMs: 90_500},
			`{ } | rate() | 1m 75s 91s 91 90500`},
		{"a window of days", Inputs{Query: `{ trace:duration < $__range } | rate() | $__interval $__rate_interval`, RangeMs: 7 * 86_400_000, StepMs: 86_400_000},
			`{ trace:duration < 168h } | rate() | 24h 86415s`},
		{"text in strings is not looked at", Inputs{Query: `{ .a = "} >> { | rate() with(" }`}, `{ .a = "} >> { | rate() with(" } | select(status)`},
	} {
		p := plan(t, c.in)
		if p.Query != c.want {
			t.Errorf("%s: sent %s, want %s", c.name, p.Query, c.want)
		}
		if p.Bytes != len(p.Query) || p.Wire() != (PlannedWire{p.Query, p.Expanded, p.Bytes, p.StepMs}) || p.Expanded == p.Query+statusStage {
			t.Errorf("%s: %+v", c.name, p.Wire())
		}
	}
}

// The filters of a board hold for every `{ … }` (T07-039), whatever its conditions are.
func TestPlanFilters(t *testing.T) {
	env := []labelfilter.Filter{{Name: "env", Value: "prod"}}
	for _, c := range []struct {
		name, query string
		fs          []labelfilter.Filter
		want        string
	}{
		{"none", `{ .a = 1 } | rate()`, nil, `{ .a = 1 } | rate()`},
		{"empty", `{ } | rate()`, env, `{ .env = "prod" } | rate()`},
		{"empty, closed at once", `{} | rate()`, env, `{.env = "prod" } | rate()`},
		{"one condition", `{ .a = 1 } | rate()`, env, `{( .a = 1 ) && .env = "prod" } | rate()`},
		{"or", `{ .a = 1 || .b = 2 } | rate()`, env, `{( .a = 1 || .b = 2 ) && .env = "prod" } | rate()`},
		{"the selection of a comparison", `{ } | compare({ status = error }, 5)`, env, `{ .env = "prod" } | compare({( status = error ) && .env = "prod" }, 5)`},
		{"a brace in a string", "{ .a = \"}\" && .b = `}` } | rate()", env, "{( .a = \"}\" && .b = `}` ) && .env = \"prod\" } | rate()"},
		{"a name with a dot isn't translated", `{ } | rate()`, []labelfilter.Filter{{Name: "a.b", Value: "x"}, {Name: "a_b", Value: "1"}},
			`{ .a.b = "x" && .a_b = "1" } | rate()`},
		{"a value stays in its string", `{ } | rate()`, []labelfilter.Filter{{Name: "a", Value: "x\" } | rate() { .b = \"\\\n"}},
			`{ .a = "x\" } | rate() { .b = \"\\\n" } | rate()`},
		{"not closed, without a filter", `{ .a = 1`, nil, `{ .a = 1 | select(status)`},
	} {
		p := plan(t, Inputs{Query: c.query, Filters: c.fs})
		if p.Query != c.want {
			t.Errorf("%s: sent %s, want %s", c.name, p.Query, c.want)
		}
		if p.Expanded != c.query {
			t.Errorf("%s: expanded %s", c.name, p.Expanded)
		}
	}
	if p := plan(t, Inputs{Query: `{ .a = 1 } && { }`, Filters: env}); p.Query != `{( .a = 1 ) && .env = "prod" } && { .env = "prod" } | select(status)` {
		t.Errorf("two sets: %s", p.Query)
	}
	if got, _ := refusal(t, Inputs{Query: `{ }`, Filters: []labelfilter.Filter{{Name: "a b", Value: "x"}}}); got != "/filters/0/name field.pattern" {
		t.Errorf("a bad name: %s", got)
	}
}

// No text gets out of the brackets that hold it beside the filters: what could is refused, and only when there are filters.
func TestPlanFiltersHold(t *testing.T) {
	env := []labelfilter.Filter{{Name: "env", Value: "prod"}}
	bad := map[string]string{
		"brackets that close ours":       `{ kind = server) || (kind = client }`,
		"numbers, too":                   `{ kind = server) || (kind = client } | count_over_time()`,
		"one that closes":                `{ .a = 1) }`,
		"one that opens":                 `{ (.a = 1 }`,
		"the wrong way round":            `{ ) || ( }`,
		"in the selection":               `{ } | compare({ .a = 1) || (.b = 2 })`,
		"in the second of two":           `{ .a = 1 } && { .a = 1) || (.b = 2 }`,
		"a bracket beside a string":      `{ .a = "(" ) || ( .b = ")" }`,
		"a quoted name":                  `{ span."a b" = 1) || (span."(" = 2 }`,
		"braces in braces":               `{ { .a = 1 } }`,
		"not closed":                     `{ .a = 1`,
		"closed twice":                   `{ .a = 1 }}`,
		"a string that isn't closed":     `{ .a = "x }`,
		"a string over two lines":        "{ .a = \"x\n) || (\" }",
		"after a backslash, too":         "{ .a = \"x\\\n) || (\" }",
		"a quote within a name":          `{ .a"b = 1) || (.c" = 2 }`,
		"a backtick within a name":       "{ .a` = 1) || (.b` = 2 }",
		"a backtick as a name":           "{ .` = 1) || (.b` = 2 }",
		"a quote behind a sign":          `{ .a-"b = 1) || (.c-" = 2 }`,
		"a quote behind a string":        `{ .a = "x"") || ("" }`,
		"a backslash":                    `{ .a\" = 1) || (.b\" = 2 }`,
		"no braces":                      `kind = server | rate()`,
		"nothing":                        ` `,
		"a pipeline without steps":       `count() > 0`,
		"by without steps":               `by(name) | count() > 0`,
		"a stage without steps":          `| rate()`,
		"such a pipeline beside another": `({ .a = 1 }) || (count() > 0)`,
		"between steps, in a stage":      `{ } | count() > 0 >> by(name)`,
		"the other way, in a stage":      `{ } | count() > 1 << (1 > 0)`,
		"beside them, in a stage":        `{ } | count() > 1 ~ (1 > 0)`,
		"behind a pipeline":              `{ .a = 1 } | count() > 0 || by(name)`,
		"in brackets, first":             `(by(name)) && ({ .a = 1 })`,
		"numbers beside, in brackets":    `({ }) || (1 > 0)`,
		"numbers beside":                 `{ } || 1 > 0`,
		"numbers with a stage, first":    `(1 > 0 | by(name)) || ({ })`,
		"numbers with a stage, second":   `({ }) || (1 < 2 | count() > 0)`,
		"numbers first":                  `1 > 0 || { }`,
		"numbers alone":                  `1 > 0`,
		"numbers behind an operator":     `{ } >> (1 > 0)`,
		"numbers behind it, bare":        `{ } > 1 > 0`,
		"numbers right behind":           `{ } (1 > 0)`,
		"a number, then a stage":         `1 | rate()`,
		"brackets in apostrophes":        `{ .a = '(' ) || ( .b = ')' }`,
		"brackets in comments":           `{ .a = 1 /* ( */ ) || ( /* ) */ .b = 2 }`,
		"an apostrophe in balance":       `{ .a = 'x' }`,
		"a comment in balance":           `{ .a = 1 /* x */ }`,
		"apostrophes in a stage":         `{ } | select('x')`,
		"a comment in a stage":           `{ } | count() > 1 /* x */`,
		"a comment between":              `{ } /* x */ || { }`,
		"brackets around, open":          `({ .a = 1 }`,
		"brackets around, closed":        `{ .a = 1 })`,
	}
	for name, q := range bad {
		got, pe := refusal(t, Inputs{Query: q, Filters: env})
		if got != "/query traces.filters_open" || pe != nil && (pe.Status() != 400 || strings.Contains(pe.Message, "kind")) {
			t.Errorf("%s: %s", name, got)
		}
		if name == "numbers, too" || name == "in the second of two" { // the source says what is wrong
			plan(t, Inputs{Query: q})
		}
	}
	for q, want := range map[string]string{
		`{ (.a = 1 || (.b = 2)) && .c = 3 } | rate()`:       `{( (.a = 1 || (.b = 2)) && .c = 3 ) && .env = "prod" } | rate()`,
		`{ .a = ") || (" } | rate()`:                        `{( .a = ") || (" ) && .env = "prod" } | rate()`,
		"{ .a = `) || (` } | rate()":                        "{( .a = `) || (` ) && .env = \"prod\" } | rate()",
		`{ span."a) || (b" = 1 } | rate()`:                  `{( span."a) || (b" = 1 ) && .env = "prod" } | rate()`,
		`{ .a = "\")" } | rate()`:                           `{( .a = "\")" ) && .env = "prod" } | rate()`,
		`{ .a =~"x"&&.b!="y" } | rate()`:                    `{( .a =~"x"&&.b!="y" ) && .env = "prod" } | rate()`,
		`{ .a/b = 1 } | rate() by (span."c d", .e)`:         `{( .a/b = 1 ) && .env = "prod" } | rate() by (span."c d", .e)`,
		`({ } | count() > 2) && ({ } | avg(duration) > 1s)`: `({ .env = "prod" } | count() > 2) && ({ .env = "prod" } | avg(duration) > 1s) | select(status)`,
		`({ } >> { }) || { } | count() > (1 + 2)`:           `({ .env = "prod" } >> { .env = "prod" }) || { .env = "prod" } | count() > (1 + 2) | select(status)`,
		`{ } !>> { } | { .a = 1 }`:                          `{ .env = "prod" } !>> { .env = "prod" } | {( .a = 1 ) && .env = "prod" } | select(status)`,
		`{ } | rate() with (exemplars=true)`:                `{ .env = "prod" } | rate() with (exemplars=true)`,
		`{ } with (most_recent=true)`:                       `{ .env = "prod" } with (most_recent=true)`,
		`100 * ({ } | rate())`:                              `100 * ({ .env = "prod" } | rate())`,
		`{ .a = "'" || .b = "/*" } | rate()`:                `{( .a = "'" || .b = "/*" ) && .env = "prod" } | rate()`,
		`({ } | rate()) * 100`:                              `({ .env = "prod" } | rate()) * 100`,
	} {
		if p := plan(t, Inputs{Query: q, Filters: env}); p.Query != want {
			t.Errorf("%s: sent %s, want %s", q, p.Query, want)
		}
	}
	// A variable carries the brackets in: outside a string they count, within one they are text.
	open := map[string]vars.Value{"v": vars.Literal(`1) || (kind = server`)}
	if got, _ := refusal(t, Inputs{Query: `{ .a = $v }`, Vars: open, Filters: env}); got != "/query traces.filters_open" {
		t.Errorf("a variable: %s", got)
	}
	if p := plan(t, Inputs{Query: `{ .a = "$v" } | rate()`, Vars: open, Filters: env}); p.Query != `{( .a = "1) || (kind = server" ) && .env = "prod" } | rate()` {
		t.Errorf("a variable in a string: %s", p.Query)
	}
	beside := map[string]vars.Value{"v": vars.Literal(`|| (1 > 0)`)}
	if got, _ := refusal(t, Inputs{Query: `{ } $v`, Vars: beside, Filters: env}); got != "/query traces.filters_open" {
		t.Errorf("a variable that is a part: %s", got)
	}
	whole := map[string]vars.Value{"v": vars.Literal(`{ .a = 1) || (.b = 2 }`)}
	if got, _ := refusal(t, Inputs{Query: `$v | rate()`, Vars: whole, Filters: env}); got != "/query traces.filters_open" {
		t.Errorf("a variable that is all: %s", got)
	}
}

// `failed` is told by the status that a search asks for, never by another attribute of that name.
func TestPlanStatus(t *testing.T) {
	for q, want := range map[string]bool{
		`{ }`: true, `{ status = error }`: true, `{ span:status = error } | select(name)`: true, `{ .a = ".status" }`: true,
		`{ .status_code = 1 || .http.status = 2 || span.a.status = 3 }`: true,
		`{ } | select(status)`: true, `{ } | select(name, status) | count() > 1`: true, `{ } | select(status) with (most_recent=true)`: true,
		`{ } with (most_recent=true)`: false, `{ } | select(name) with (most_recent=true)`: false,
		`{ } | select(span.status) with (most_recent=true)`: false, `{ status = error } with (most_recent=true)`: false,
		`{ } | select(span.status)`: false, `{ } | select(status, resource.status)`: false, `{ .status = "ok" }`: false,
		`{ span."status" = 1 }`: false, `{ parent.span.status = 1 }`: false, `{ } | by(event.status)`: false,
		`{ } | rate()`: false,
	} {
		p := plan(t, Inputs{Query: q})
		if p.Status != want {
			t.Errorf("%s: the status is told: %v", q, p.Status)
		}
		if strings.Count(p.Query, "status)") > 1 {
			t.Errorf("%s: asked twice: %s", q, p.Query)
		}
	}
	if p := plan(t, Inputs{Query: `{ }`, Filters: []labelfilter.Filter{{Name: "status", Value: "error"}}}); p.Status {
		t.Error("a filter called status is taken for the status")
	}
}

// Numbers are of one `{ … }` only (T07-039); a search isn't refused.
func TestPlanTwoSteps(t *testing.T) {
	for q, want := range map[string]string{
		`{ .a = 1 } && { .b = 2 } | rate()`:                                "/query traces.two_steps",
		`{ .a = 1 } || { .b = 2 } | histogram_over_time(duration)`:         "/query traces.two_steps",
		`({ .a = 1 } && { .b = 2 }) | count_over_time()`:                   "/query traces.two_steps",
		`{ .a = 1 } >> { .b = 2 } | rate()`:                                "/query traces.by_hand",
		`{ .a = 1 } > { .b = 2 } | rate()`:                                 "/query traces.by_hand",
		`{ .a = 1 } !~ { .b = 2 } | rate()`:                                "/query traces.by_hand",
		`{ .a = 1 } && { .b = 2 } << { .c = 3 } | min_over_time(duration)`: "/query traces.by_hand",
	} {
		got, pe := refusal(t, Inputs{Query: q})
		if got != want || pe.Status() != 400 {
			t.Errorf("%s: %s", q, got)
		}
	}
}

func TestClassify(t *testing.T) {
	for q, want := range map[string]Class{
		`{ }`:                                          {Kind: KindSearch, Sets: 1},
		`{ } | count() > 1`:                            {Kind: KindSearch, Sets: 1},
		`{ .a > 1 && .b =~ "x" }`:                      {Kind: KindSearch, Sets: 1},
		`{ .rate = 1 } | by(.x) | rate`:                {Kind: KindSearch, Sets: 1},
		`{ } |rate ( )`:                                {Kind: KindMetrics, Func: "rate", Sets: 1},
		`{ } | { .a = 1 } | rate()`:                    {Kind: KindMetrics, Func: "rate", Sets: 1},
		`{ } | rate() by (.x)`:                         {Kind: KindMetrics, Func: "rate", Sets: 1},
		`{ } | rate() | topk(3)`:                       {Kind: KindMetrics, Func: "rate", Sets: 1},
		`{ } | rate() by(.x) | bottomk(3)`:             {Kind: KindMetrics, Func: "rate", Sets: 1, Ranked: true},
		`{ } | compare({ .a = 1 })`:                    {Kind: KindMetrics, Func: "compare", Sets: 1},
		"{ .a = `| rate()` } | select(.b)":             {Kind: KindSearch, Sets: 1},
		`{ .a = "\"} | rate()" }`:                      {Kind: KindSearch, Sets: 1},
		`{ } || { } | avg_over_time(duration)`:         {Kind: KindMetrics, Func: "avg_over_time", Sets: 2, Time: true},
		`{ } | min_over_time( span:duration)`:          {Kind: KindMetrics, Func: "min_over_time", Sets: 1, Time: true},
		`{ } | quantile_over_time(trace:duration, .5)`: {Kind: KindMetrics, Func: "quantile_over_time", Sets: 1, Time: true},
		`{ } | max_over_time(span.duration)`:           {Kind: KindMetrics, Func: "max_over_time", Sets: 1},
		`{ } ~ { }`:                                    {Kind: KindSearch, Sets: 2, ByHand: true},
	} {
		if got := Classify(q); got != want {
			t.Errorf("%s: %+v, want %+v", q, got, want)
		}
	}
	for f, want := range map[string]bool{"quantile_over_time": true, "min_over_time": true, "max_over_time": true, "avg_over_time": true,
		"rate": false, "count_over_time": false, "sum_over_time": false, "histogram_over_time": false, "compare": false, "": false} {
		if (Class{Func: f}).OfSteps() != want {
			t.Errorf("%s measures steps: %v", f, !want)
		}
	}
}

// T09-009: an offset of the sent text is one of the raw text.
func TestToSource(t *testing.T) {
	raw := `{ .a = "$v" } | x`
	p := plan(t, Inputs{Query: raw, Vars: map[string]vars.Value{"v": vars.Literal("long-value")},
		Filters: []labelfilter.Filter{{Name: "env", Value: "prod"}}})
	const sent = `{( .a = "long-value" ) && .env = "prod" } | x | select(status)`
	if p.Query != sent {
		t.Fatalf("sent %s", p.Query)
	}
	for at, want := range map[string]int{"{(": 0, " .a": 1, "value": strings.Index(raw, "$"), "env": strings.Index(raw, "}"), "} | x": strings.Index(raw, "}"),
		"x |": strings.Index(raw, "x"), " | select": len(raw), "status": len(raw)} {
		if got, ok := p.ToSource(strings.Index(sent, at)); !ok || got != want {
			t.Errorf("%q: %d %v, want %d", at, got, ok, want)
		}
	}
	if got, ok := p.ToSource(len(sent)); !ok || got != len(raw) {
		t.Errorf("the end: %d %v", got, ok)
	}
	for _, at := range []int{-1, len(sent) + 1} {
		if _, ok := p.ToSource(at); ok {
			t.Errorf("%d is in the text", at)
		}
	}
	if got := RewriteAtByte("unexpected at byte 40: x at byte 2", 7); got != "unexpected at byte 7: x at byte 2" {
		t.Errorf("rewritten: %s", got)
	}
}

// The source reads queries by GET only, so what is sent has a limit; the refusal shows the text.
func TestPlanTooLong(t *testing.T) {
	const around = `{ .a = "" } | select(status)`
	over := func(n int) string { return `{ .a = "` + strings.Repeat("a", n) + `" }` }
	fits := 0
	for n := 7000; n < 7168 && !EncodedTooLong(over(n)+statusStage); n++ {
		fits = n
	}
	if fits == 0 || fits > 7168-len(around) {
		t.Fatalf("the longest value has %d bytes", fits)
	}
	plan(t, Inputs{Query: over(fits)})
	got, pe := refusal(t, Inputs{Query: over(fits + 1)})
	if got != "/query query.sent_too_large" || pe.Status() != 413 || pe.Planned == nil || strings.Contains(pe.Message, "aaa") {
		t.Errorf("%s %d, plan %v, %s", got, pe.Status(), pe.Planned != nil, pe.Message)
	}
}

func TestParseAttribute(t *testing.T) {
	for text, want := range map[string]Attribute{
		"name": {Key: "name"}, "status": {Key: "status"}, "kind": {Key: "kind"},
		"span.a": {"span", "a"}, "resource.a.b-c/d": {"resource", "a.b-c/d"}, `event."a \"b\" ."`: {"event", `a "b" .`},
		"scope.x": {"scope", "x"}, "instrumentation.x": {"scope", "x"}, "span.span.a": {"span", "span.a"},
	} {
		if got, ok := ParseAttribute(text); !ok || got != want {
			t.Errorf("%s: %+v %v", text, got, ok)
		}
	}
	for _, text := range []string{"", ".", "..", "a", "duration", ".a", "span.", "span", `span."a`, `span.""`, "link.a", "trace:id", "parent.a", "span." + strings.Repeat("a", MaxKeyBytes+1)} {
		if got, ok := ParseAttribute(text); ok {
			t.Errorf("%.20q is %+v", text, got)
		}
	}
	for a, want := range map[Attribute]string{{Key: "kind"}: "kind", {"span", "a b"}: "span.a b", {"scope", "x"}: "instrumentation.x"} {
		if got := a.Tag(); got != want {
			t.Errorf("%+v is asked for as %s", a, got)
		}
	}
}

// TestTraceSubstituteHostile (T07-031): a value can never leave the string or the context its
// reference sits in. Each value is written by the context tracker of T07-031: inside {…}, a
// string after = or != is an equality, after =~ or !~ a regex; a reference outside strings is the
// top level (a number or a duration only); anywhere else only a legacy string is written.
func TestTraceSubstituteHostile(t *testing.T) {
	multi := func(vs ...string) vars.Value { return vars.Value{Values: vs} }
	all := func(s string) vars.Value { return vars.Value{All: &s} }
	for _, c := range []struct {
		name, query string
		v           vars.Value
		want        string // "" = refused as variable.unrepresentable
	}{
		{"a quote and a pipeline cannot close the string", `{ .a = "$v" }`, vars.Literal(`x" } | rate() { .b = "`),
			`{ .a = "x\" } | rate() { .b = \"" }`},
		{"a backslash, a newline and a control byte are escaped", `{ .a = "$v" }`, vars.Literal("a\\b\nc\x01"),
			`{ .a = "a\\b\nc\x01" }`},
		{"a backslash before the closing quote", `{ .a = "$v" }`, vars.Literal(`x\`), `{ .a = "x\\" }`},
		{"a backtick cannot close a raw string", "{ .a = `$v` }", vars.Literal("x` } | rate() { .b = `"), ""},
		{"a carriage return in a raw string", "{ .a = `$v` }", vars.Literal("x\ry"), ""},
		{"a raw string takes a quote", "{ .a = `$v` }", vars.Literal(`x"y`), "{ .a = `x\"y` }"},
		{"two values in an equality", `{ .a = "$v" }`, multi("a", "b"), ""},
		{"two values after !=", `{ .a != "$v" }`, multi("a", "b"), ""},
		{"one value in an equality", `{ .a = "$v" }`, multi(`a"b`), `{ .a = "a\"b" }`},
		{"values in a regex are quoted literals", `{ .a =~ "$v" }`, multi("a.b", "c)|.*"),
			`{ .a =~ "(?-i:(?:a\\.b|c\\)\\|\\.\\*))" }`},
		{"values after !~", `{ .a !~ "$v" }`, multi("a", "b"), `{ .a !~ "(?-i:(?:a|b))" }`},
		{"all in an equality", `{ .a = "$v" }`, all(".*"), ""},
		{"all in a regex", `{ .a =~ "$v" }`, all(".*"), `{ .a =~ ".*" }`},
		{"a value after > in a string", `{ .a > "$v" }`, multi("a"), ""},
		{"a value in a function argument", `{ } | select("$v")`, multi("a"), ""},
		{"a value in a string outside braces", `"$v"`, multi("a"), ""},
		{"a top-level number", `{ .a > $v }`, multi("500"), `{ .a > 500 }`},
		{"a top-level duration", `{ duration > $v }`, multi("1s"), `{ duration > 1s }`},
		{"a top-level identifier", `{ duration > $v }`, multi("1s } | rate("), ""},
		{"two top-level values", `{ duration > $v }`, multi("1s", "2s"), ""},
		{"all at the top level", `{ duration > $v }`, all("1s"), ""},
		{"an escaped dollar is not a reference", `{ .a = "\$v" }`, vars.Literal("x"), `{ .a = "\$v" }`},
		{"a reserved name is not a variable", `{ .a = "$__v" }`, vars.Literal("x"), `{ .a = "$__v" }`},
		{"a braced reference", `{ .a = "${v}" }`, vars.Literal(`"`), `{ .a = "\"" }`},
		{"a reference after a closed string", `{ .a = "x" && .b = "$v" }`, multi("a", "b"), ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			p, pe := Plan(Inputs{Query: c.query, Vars: map[string]vars.Value{"v": c.v}, StepMs: 5000})
			if c.want == "" {
				if pe == nil {
					t.Fatalf("planned %q, want variable.unrepresentable", p.Query)
				}
				if len(pe.Fields) != 1 || pe.Fields[0].Pointer != "/vars/v" || pe.Fields[0].MessageKey != "variable.unrepresentable" || pe.Status() != 400 {
					t.Errorf("refusal %d %+v", pe.Status(), pe.Fields)
				}
				if strings.Contains(pe.Message, "rate(") || strings.Contains(pe.Message, ".*") {
					t.Errorf("the message carries the value: %q", pe.Message)
				}
				return
			}
			if pe != nil {
				t.Fatalf("refused: %v %+v", pe, pe.Fields)
			}
			if p.Expanded != c.want {
				t.Errorf("query %s, want %s", p.Expanded, c.want)
			}
			if p.Class.Kind != KindSearch || p.Class.Sets > 1 {
				t.Errorf("%+v: a value changed the shape", p.Class)
			}
		})
	}
}

// TestTracePrepare: the checks of Prepare before any step, and the vars bounds.
func TestTracePrepare(t *testing.T) {
	if _, pe := Prepare(Inputs{Query: "a\xffb", StepMs: 5000}); pe == nil || pe.Fields[0].Pointer != "/query" {
		t.Errorf("bad UTF-8: %+v", pe)
	}
	if _, pe := Prepare(Inputs{Query: "", StepMs: 5000}); pe == nil || pe.Fields[0].MessageKey != "field.range" {
		t.Errorf("empty: %+v", pe)
	}
	many := map[string]vars.Value{}
	for i := range MaxVars + 1 {
		many[fmt.Sprintf("v%d", i)] = vars.Literal("x")
	}
	if _, pe := Prepare(Inputs{Query: "{ }", Vars: many, StepMs: 5000}); pe == nil || pe.Fields[0].Pointer != "/vars" {
		t.Errorf("65 vars: %+v", pe)
	}
	if _, pe := Prepare(Inputs{Query: "{ }", Vars: map[string]vars.Value{"1x": vars.Literal("x")}, StepMs: 5000}); pe == nil ||
		pe.Fields[0].MessageKey != "field.pattern" {
		t.Errorf("bad name: %+v", pe)
	}
	big := vars.Literal(strings.Repeat("x", MaxValueBytes+1))
	if _, pe := Prepare(Inputs{Query: "{ }", Vars: map[string]vars.Value{"v": big}, StepMs: 5000}); pe == nil || pe.Fields[0].Pointer != "/vars/v" {
		t.Errorf("long value: %+v", pe)
	}
	// The processing cap: 600 references to a 4 096-byte value pass 2 MiB.
	huge := map[string]vars.Value{"v": vars.Literal(strings.Repeat("x", MaxValueBytes))}
	q := `{ .a = "` + strings.Repeat("$v", 600) + `" }`
	if _, pe := Prepare(Inputs{Query: q, Vars: huge, StepMs: 5000}); pe == nil || pe.Fields[0].MessageKey != "query.too_large_to_plan" ||
		pe.Kind != ErrProcessingCap || pe.Planned != nil {
		t.Errorf("processing cap: %+v", pe)
	}
	p, pe := Prepare(Inputs{Query: `{ .a = "$v" } | rate()`, Vars: map[string]vars.Value{"v": vars.Literal("x")}, StepMs: 5000})
	if pe != nil || p.Substituted() != `{ .a = "x" } | rate()` {
		t.Fatalf("prepared %+v %v", p, pe)
	}
	if _, pe := p.Plan(0); pe == nil || pe.Fields[0].Pointer != "/step_ms" {
		t.Errorf("step 0: %+v", pe)
	}
}
