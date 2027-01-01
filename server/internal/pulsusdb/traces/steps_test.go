package traces

import (
	"math/rand/v2"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

func planOf(t *testing.T, query string, fs ...labelfilter.Filter) Planned {
	t.Helper()
	p, e := Plan(Inputs{Query: query, StepMs: 1000, RangeMs: 60_000, Filters: fs, Vars: map[string]vars.Value{}})
	if e != nil {
		t.Fatalf("%s: %v", query, e)
	}
	return p
}

// unit:traces-plan: the steps of a query are its `{ … }`; what chooses them otherwise is refused.
func TestStepsOf(t *testing.T) {
	for query, want := range map[string]string{
		`{ }`:                         `{ }`,
		"  { .a = 1 }  ":              `{ .a = 1 }`,
		`{ .a = "}" } | rate()`:       `{ .a = "}" }`,
		`{ .a = 1 } | select(.b, .c)`: `{ .a = 1 }`,
		`{ .a = 1 } | select(.b) | quantile_over_time(duration, .5) by (.c) | topk(5)`:  `{ .a = 1 }`,
		`{ .a = 1 } | rate() by (.c) > 100`:                                             `{ .a = 1 }`,
		`{ .a = 1 } | compare({ .b = ")" }, 10)`:                                        `{ .a = 1 }`,
		`{ .a = 1 } with (sample=true)`:                                                 `{ .a = 1 }`,
		"{ .a = 1 }\n&&  { .b = `x && y` } | select(name)":                              "{ .a = 1 }\n&&  { .b = `x && y` }",
		`{ (nestedSetParent < 0 || .x = "a|b") && duration > 5ms } | count_over_time()`: `{ (nestedSetParent < 0 || .x = "a|b") && duration > 5ms }`,
	} {
		s, e := StepsOf(planOf(t, query))
		if e != nil {
			t.Errorf("%s: %v", query, e)
			continue
		}
		if got := s.Then("").Query; got != want {
			t.Errorf("%s: %q", query, got)
		}
		if two := strings.Contains(query, "&&  {"); s.Several() != two || (s.Countable() != nil) != two {
			t.Errorf("%s: several: %t", query, s.Several())
		}
	}
	for _, query := range []string{`{ } >> { }`, `{ } > { }`, `{ } ~ { }`, `{ } || { }`, `({ } && { })`, `({ })`, `{ } | count() > 2`, `{ } | by(.a)`, `{ } | avg(duration) > 1s | select(.b)`,
		`{ } | select(.a) || { }`, `{ .a = 1`, `{ .a = 1) }`, `count() > 2`, `{ .a = 'x' }`, `{ } && `, `{ } | select(.a) | count() = 3`, `{ } > 100`, `{ } | coalesce()`} {
		p, e := Plan(Inputs{Query: query, StepMs: 1000})
		if e == nil {
			_, e = StepsOf(p)
		}
		if e == nil || e.Fields[0].MessageKey != "traces.by_hand" || e.Status() != 400 || strings.Contains(e.Message, ".a") {
			t.Errorf("%s: %v", query, e)
		}
	}
}

// What is added holds beside all that the user wrote, and a place in his part is found again.
func TestStepsWith(t *testing.T) {
	f := labelfilter.Filter{Name: "env", Value: "x"}
	for _, c := range []struct{ query, more, want string }{
		{`{ .a = 1 || .b = 2 }`, `duration > 1s`, `{ ( .a = 1 || .b = 2 ) && duration > 1s } | rate()`},
		{`{  }`, `duration > 1s`, `{ duration > 1s } | rate()`},
	} {
		s, _ := StepsOf(planOf(t, c.query))
		if got := s.With(c.more, "| rate()").Query; got != c.want {
			t.Errorf("%s: %s", c.query, got)
		}
	}
	query := `  { .a = 1 || .bad = 2 } | rate()`
	p := planOf(t, query, f)
	s, _ := StepsOf(p)
	for name, asked := range map[string]Asked{"then": s.Then("| count_over_time()"), "with": s.With("duration > 1s", "")} {
		if !strings.Contains(asked.Query, `&& .env = "x"`) {
			t.Errorf("%s: without the filter: %s", name, asked.Query)
		}
		at, ok := asked.InPlan(strings.Index(asked.Query, ".bad"))
		raw, ok2 := p.ToSource(at)
		if !ok || !ok2 || raw != strings.Index(query, ".bad") {
			t.Errorf("%s: %d is %d in the text", name, at, raw)
		}
		if _, ok := asked.InPlan(len(asked.Query) - 1); ok != (name == "with" && false) {
			t.Errorf("%s: the end is in the plan", name)
		}
	}
	all, _ := s.AllSteps()
	if _, ok := all.Then("").InPlan(5); !ok {
		t.Error("nothing was taken out, but the places are lost")
	}
}

// The condition for the first step of a request goes only where it must hold.
func TestAllSteps(t *testing.T) {
	f := labelfilter.Filter{Name: "env", Value: "x"}
	for _, c := range []struct {
		query, want string
		first       bool
		fs          []labelfilter.Filter
	}{
		{`{ nestedSetParent < 0 }`, `{  }`, true, nil},
		{`{ nestedSetParent<0 && .a = "x && y" }`, `{ .a = "x && y" }`, true, nil},
		{"{ .a = 1 && ( .b = 2 && (nestedSetParent\n<0)) && .c = 3 }", `{ .a = 1 && .b = 2 && .c = 3 }`, true, nil},
		{`{ (nestedSetParent < 0) && (.a = 1 || .b = 2) }`, `{ (.a = 1 || .b = 2) }`, true, nil},
		{`{ nestedSetParent < 0 }`, `{ .env = "x" }`, true, []labelfilter.Filter{f}},
		{`{ nestedSetParent < 0 && .a = 1 }`, `{ .a = 1 && .env = "x" }`, true, []labelfilter.Filter{f}},
		{`{ nestedSetParent < 0 || .a = 1 }`, `{ nestedSetParent < 0 || .a = 1 }`, false, nil},
		{`{ !(nestedSetParent < 0) }`, `{ !(nestedSetParent < 0) }`, false, nil},
		{`{ .a = "nestedSetParent < 0" }`, `{ .a = "nestedSetParent < 0" }`, false, nil},
		{`{ nestedSetParent > 0 }`, `{ nestedSetParent > 0 }`, false, nil},
		{`{ }`, `{ }`, false, nil},
	} {
		s, e := StepsOf(planOf(t, c.query, c.fs...))
		if e != nil {
			t.Fatal(e)
		}
		all, first := s.AllSteps()
		if got := strings.Join(strings.Fields(all.Then("").Query), " "); first != c.first || got != strings.Join(strings.Fields(c.want), " ") {
			t.Errorf("%s: %t %s, want %s", c.query, first, got, c.want)
		}
		if first {
			if _, ok := all.Then("").InPlan(3); ok {
				t.Errorf("%s: a place in what was made anew", c.query)
			}
		}
	}
}

// An attribute is read back as it was written, whatever its key has; and in an answer it is known by either form.
func TestAttributeText(t *testing.T) {
	r := rand.New(rand.NewPCG(4, 4)) //nolint:gosec // the same keys each time
	pieces := []string{"a", "B_1", ".", " ", `"`, `\`, "é", "\n", "\t", "$", "{", "}", "-", "/", "0", "`", "\x01", "名"}
	for range 3000 {
		a := Attribute{Scope: []string{"resource", "span", "event", "scope"}[r.IntN(4)]}
		for range 1 + r.IntN(6) {
			a.Key += pieces[r.IntN(len(pieces))]
		}
		if got, ok := ParseAttribute(a.Text()); !ok || got != a {
			t.Fatalf("%+v is written %s and read %+v", a, a.Text(), got)
		}
		if !a.Named(a.Tag()) || !a.Named(a.Text()) || a.Named(a.Tag()+"x") {
			t.Errorf("%+v isn't known by its name", a)
		}
		if got, ok := ParseLabel(a.Tag()); !strings.HasPrefix(a.Key, `"`) && (!ok || got != a) {
			t.Errorf("the label %s is %+v", a.Tag(), got)
		}
		if classed := Classify(OfIDs([]string{"ab"}, []Attribute{a})); classed.Sets != 1 || classed.Kind != KindSearch {
			t.Errorf("%s: %+v", a.Text(), classed)
		}
	}
	for a, want := range map[Attribute]string{{Key: "kind"}: "kind", {"span", "a.b"}: "span.a.b", {"scope", "x"}: "instrumentation.x", {"span", "a b"}: `span."a b"`, {"span", "a-b"}: `span."a-b"`} {
		if got := a.Text(); got != want {
			t.Errorf("%+v is written %s", a, got)
		}
	}
	for label, want := range map[string]Attribute{"name": {Key: "name"}, `span."a b"`: {"span", "a b"}, "span.a b": {"span", "a b"}} {
		if got, ok := ParseLabel(label); !ok || got != want {
			t.Errorf("%s: %+v", label, got)
		}
	}
	for _, label := range []string{"rootName", "instrumentation:name", "statusMessage", "trace:duration", "__meta_type", "link.a", "span."} {
		if got, ok := ParseLabel(label); ok {
			t.Errorf("%s: %+v", label, got)
		}
	}
}

func TestTraceDuration(t *testing.T) {
	for ns, want := range map[int64]string{0: "0s", 1: "1ns", 1_500: "1500ns", 2_000: "2us", 1_500_000: "1500us", 3_000_000: "3ms", 90_000_000_000: "90s"} {
		if got := Duration(ns); got != want {
			t.Errorf("%d: %s", ns, got)
		}
	}
}

// As many ids are asked for at once as the source takes.
func TestIDsPerRead(t *testing.T) {
	id := strings.Repeat("a", 32)
	for _, bytes := range []int{1, 100, 1024} {
		for n := range 14 {
			var as []Attribute
			for i := range n {
				as = append(as, Attribute{"span", strings.Repeat("é", bytes/2) + string(rune('a'+i))})
			}
			got := IDsPerRead(as, 1000)
			ids := make([]string, got)
			for i := range ids {
				ids[i] = id
			}
			if got > 0 && EncodedTooLong(OfIDs(ids, as)) {
				t.Errorf("%d ids with %d keys of %d bytes are too long", got, n, bytes)
			}
			if !EncodedTooLong(OfIDs(append(ids, id, id), as)) {
				t.Errorf("%d ids with %d keys of %d bytes: more would fit", got, n, bytes)
			}
		}
	}
	if IDsPerRead(nil, 50) != 50 {
		t.Error("fifty ids don't fit")
	}
}

// Which queries are about all steps of their requests, once the condition for the first of each is out.
func TestStepsWhole(t *testing.T) {
	for query, want := range map[string]bool{"{ }": true, "{}": true, "{ true }": true, "{ nestedSetParent < 0 }": true, "{ nestedSetParent<0 && true } | rate()": true,
		"{ (nestedSetParent < 0) }": true, "{ nestedSetParent < 0 && kind = server }": false, "{ nestedSetParent < 0 || true }": false, "{ .a = 1 }": false, "{ } && { }": false, "{ nestedSetParent < 0 && traceDuration > 1.5s }": true, "{ rootName = `kind = x` || trace:duration <= 20ms }": true,
		`{ rootName =~ "a|.b" && rootName != "x \" y" }`: true, `{ rootServiceName = "a" }`: false, `{ rootName = "x" && .a = "y" }`: false, `{ rootName = "x" || resource.rootName = "y" }`: false,
		"{ duration > 1s }": false, "{ status != error }": false, `{ "a" = .b }`: false, `{ rootName = name }`: false, `{ resource.service.name = "rootName" }`: false} {
		s, pe := StepsOf(planOf(t, query))
		if pe != nil {
			t.Fatalf("%s: %v", query, pe)
		}
		every, _ := s.AllSteps()
		if every.Whole() != want {
			t.Errorf("%s: %t", query, every.Whole())
		}
	}
	if got := SendersOf([]string{"ab", "cd"}, 10); got != `{ trace:id =~ "ab|cd" } | compare({ kind = client || kind = producer }, 10)` {
		t.Error(got)
	}
}

// What is asked of the attribute itself goes, whatever it is, and nothing that is also about another.
func TestStepsWithout(t *testing.T) {
	a := Attribute{"span", "a"}
	for query, want := range map[string]string{
		`{ span.a = "x && \"y" && .b = 1 }`:                   `{ .b = 1 }`,
		`{ .b = 1 && (span.a = 5 || span.a =~ "x|y") }`:       `{ .b = 1 }`,
		`{ span.a > 1ms && span.a <= -2.5 && span.a != nil }`: `{  }`,
		`{ span.ab = 1 && .a = 2 && resource.a = 3 }`:         `{ span.ab = 1 && .a = 2 && resource.a = 3 }`,
		`{ span.a = 1 || .b = 1 }`:                            `{ span.a = 1 || .b = 1 }`,
		`{ span.a = span.b }`:                                 `{ span.a = span.b }`,
		`{ "span.a = 1" = .b }`:                               `{ "span.a = 1" = .b }`,
	} {
		s, e := StepsOf(planOf(t, query))
		if e != nil {
			t.Fatalf("%s: %v", query, e)
		}
		if got := s.Without(a).Then("").Query; without(got) != without(want) {
			t.Errorf("%s: %s", query, got)
		}
	}
	if got, sure := a.OneOf([]string{`x"`, "5", "true", "1e3", "1e400", "-0.50"}); !sure || got != `(span.a = "x\"" || span.a = "5" || span.a = 5 || span.a = "true" || span.a = true || span.a = "1e3" || span.a = 1000 || span.a = "1e400" || span.a = "-0.50" || span.a = -0.50)` {
		t.Error(got)
	}
	if _, sure := a.OneOf([]string{"x", "+Inf"}); sure {
		t.Error("no query can name an infinite number")
	}
	if got := a.Contains(`a.b"`); got != `span.a =~ "(?is).*a\\.b\".*"` {
		t.Error(got)
	}
}
