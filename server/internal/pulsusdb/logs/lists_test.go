package logs

import (
	"slices"
	"testing"
)

func lineQuery(t *testing.T, text string) Planned {
	t.Helper()
	p, err := Plan(Inputs{Query: text, StepMs: 1000, RangeMs: 3_600_000})
	if err != nil || !LineQuery(p) {
		t.Fatalf("%s: %v", text, err)
	}
	return p
}

// unit:log-list-queries (T07-041).
func TestMatchers(t *testing.T) {
	got, ok := Matchers("{app=\"a\\\"}\", env!~`x|y` , \"k8s.pod\"=~\".+\",z != \"\"} | json | b=\"c\"")
	if want := []Matcher{{"app", "=", `a"}`}, {"env", "!~", "x|y"}, {"k8s.pod", "=~", ".+"}, {"z", "!=", ""}}; !ok || !slices.Equal(got, want) {
		t.Errorf("%v %q", ok, got)
	}
	for _, bad := range []string{`{app="\q"}`, `{app}`, `{app=}`, `{="x"}`, ``} {
		if got, ok := Matchers(bad); ok {
			t.Errorf("%s: %q", bad, got)
		}
	}
	if got, ok := Matchers(`{}`); !ok || len(got) != 0 {
		t.Errorf("none: %v %q", ok, got)
	}
}

func TestStagesWithout(t *testing.T) {
	for text, want := range map[string]string{
		`{a="b"}`:                               ``,
		`{a="b"} | x="1"`:                       ``,
		`{a="b"} |= "x" | json | x="1" | y="2"`: ` |= "x" | json | y="2"`,
		`{a="b"} | x=~"1|2" | x!="3"`:           ``,
		`{a="b"} | x>=500 | x<1.5s`:             ``,
		`{a="b"} | x=ip("10.0.0.0/8")`:          ``,
		"{a=\"b\"} | x=`1` != \"n\"":            ` != "n"`,
		// What is asked of it together with others stays.
		`{a="b"} | x="1" or y="2"`:   ` | x="1" or y="2"`,
		`{a="b"} | x="1" and y="2"`:  ` | x="1" and y="2"`,
		`{a="b"} | x="1", y="2"`:     ` | x="1", y="2"`,
		`{a="b"} | (x="1" or x="2")`: ` | (x="1" or x="2")`,
		// So does what only looks like it.
		`{a="b"} |= "| x=\"1\""`:       ` |= "| x=\"1\""`,
		`{a="b"} | xx="1"`:             ` | xx="1"`,
		`{a="b"} | json x="y.z"`:       ` | json x="y.z"`,
		`{a="b"} | label_format x="1"`: ` | label_format x="1"`,
	} {
		if got := StagesWithout(lineQuery(t, text), "x"); got != want {
			t.Errorf("%s: %q, not %q", text, got, want)
		}
	}
}

func TestCountLabel(t *testing.T) {
	for _, c := range [][3]string{
		{`{a="b"}`, ``, `topk(5, sum by (app) (count_over_time({a="b"} [1h])))`},
		{`{a="b"}`, ` |= "x"`, `topk(5, sum by (app) (count_over_time({a="b"} |= "x" | drop __error__, __error_details__ | keep app [1h])))`},
	} {
		if got, ok := CountLabel(c[0], c[1], "app", 5, 3_600_000); !ok || got != c[2] {
			t.Errorf("%v %s", ok, got)
		}
	}
	if got, ok := CountLabel(`{a="b"}`, "", "k8s.pod", 5, 1000); ok {
		t.Error(got)
	}
}

func TestCountValuesThatFit(t *testing.T) {
	p := lineQuery(t, `{a="b"}`)
	got, ok := CountValues(p, FieldRef{Name: "x", Like: `(?i).*a\$.*`}, 3, 3_600_000)
	if want := `topk(3, sum by (x) (count_over_time({a="b"} | x=~"(?i).*a\\$.*" | keep x [1h])))`; !ok || got != want {
		t.Errorf("%v %s", ok, got)
	}
}

// Of the queries of boards only the values that are asked for by name count.
func TestUsed(t *testing.T) {
	labels, values := Used(`sum(rate({app="a", env=~"x|y", app!="b"}[5m])) / rate({pod="$pod"}[5m])`)
	if !slices.Equal(labels, []string{"app", "env", "pod"}) || !slices.Equal(values, [][2]string{{"app", "a"}}) {
		t.Errorf("%q %q", labels, values)
	}
}

// What lines have to be taken apart for a query: those that its parser gets.
func TestCountParsed(t *testing.T) {
	for stages, want := range map[string]string{
		``:                                  ``,
		` |= "| json" | x="1"`:              ``,
		` | jsonx="1"`:                      ``,
		` | json="1"`:                       ``,
		` | json | x="1"`:                   `sum(count_over_time({a="b"} [1h]))`,
		" |= `x` | y=\"1\" |logfmt a=\"b\"": "sum(count_over_time({a=\"b\"} |= `x` | y=\"1\" [1h]))",
		` | pattern "<a> <b>"`:              `sum(count_over_time({a="b"} [1h]))`,
		` | regexp "(?P<a>x)" | json`:       `sum(count_over_time({a="b"} [1h]))`,
		` | JSON | x="1"`:                   `sum(count_over_time({a="b"} [1h]))`,
		` |LogFmt`:                          `sum(count_over_time({a="b"} [1h]))`,
		` | unpack`:                         `sum(count_over_time({a="b"} [1h]))`,
	} {
		if got, ok := CountParsed(`{a="b"}`, stages, 3_600_000); got != want || ok != (want != "") {
			t.Errorf("%s: %v %s", stages, ok, got)
		}
	}
}
