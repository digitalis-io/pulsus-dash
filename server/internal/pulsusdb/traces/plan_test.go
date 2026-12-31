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
		{"nothing can follow a hint", Inputs{Query: `{ } with (most_recent=true)`}, `{ } with (most_recent=true)`},
		{"numbers", Inputs{Query: `{ } | rate() by (span.x)`}, `{ } | rate() by (span.x)`},
		{"a variable", Inputs{Query: `{ .a = "$v" } | rate()`, Vars: lit("x")}, `{ .a = "x" } | rate()`},
		{"the step and the window", Inputs{Query: `{ } | rate() | $__interval $__rate_interval $__range $__range_s $__range_ms`, RangeMs: 90_500},
			`{ } | rate() | 1m 75s 91s 91 90500`},
		{"text in strings is not looked at", Inputs{Query: `{ .a = "} >> { | rate() with(" }`}, `{ .a = "} >> { | rate() with(" } | select(status)`},
	} {
		p := plan(t, c.in)
		if p.Query != c.want {
			t.Errorf("%s: sent %s, want %s", c.name, p.Query, c.want)
		}
		if p.Bytes != len(p.Query) || p.Wire() != (PlannedWire{p.Query, p.Expanded, p.Bytes, 60_000}) || strings.Contains(p.Expanded, "select(status)") {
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
		{"not closed", `{ .a = 1`, env, `{ .a = 1 | select(status)`},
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
		`{ }`:                                  {Kind: KindSearch, Sets: 1},
		`{ } | count() > 1`:                    {Kind: KindSearch, Sets: 1},
		`{ .a > 1 && .b =~ "x" }`:              {Kind: KindSearch, Sets: 1},
		`{ .rate = 1 } | by(.x) | rate`:        {Kind: KindSearch, Sets: 1},
		`{ } |rate ( )`:                        {Kind: KindMetrics, Func: "rate", Sets: 1},
		`{ } | { .a = 1 } | rate()`:            {Kind: KindMetrics, Func: "rate", Sets: 1},
		`{ } | rate() by (.x)`:                 {Kind: KindMetrics, Func: "rate", Sets: 1},
		`{ } | rate() | topk(3)`:               {Kind: KindMetrics, Func: "rate", Sets: 1},
		`{ } | rate() by(.x) | bottomk(3)`:     {Kind: KindMetrics, Func: "rate", Sets: 1, Ranked: true},
		`{ } | compare({ .a = 1 })`:            {Kind: KindMetrics, Func: "compare", Sets: 1},
		"{ .a = `| rate()` } | select(.b)":     {Kind: KindSearch, Sets: 1},
		`{ .a = "\"} | rate()" }`:              {Kind: KindSearch, Sets: 1},
		`{ } || { } | avg_over_time(duration)`: {Kind: KindMetrics, Func: "avg_over_time", Sets: 2},
		`{ } ~ { }`:                            {Kind: KindSearch, Sets: 2, ByHand: true},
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
	raw := `{ .a = "$v" } && x`
	p := plan(t, Inputs{Query: raw, Vars: map[string]vars.Value{"v": vars.Literal("long-value")},
		Filters: []labelfilter.Filter{{Name: "env", Value: "prod"}}})
	const sent = `{( .a = "long-value" ) && .env = "prod" } && x | select(status)`
	if p.Query != sent {
		t.Fatalf("sent %s", p.Query)
	}
	for at, want := range map[string]int{"{(": 0, " .a": 1, "value": strings.Index(raw, "$"), "env": strings.Index(raw, "}"), "} && x": strings.Index(raw, "}"),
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
