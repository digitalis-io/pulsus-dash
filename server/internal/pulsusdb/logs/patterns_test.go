package logs

import (
	"regexp"
	"testing"
)

// unit:logql-patterns-route (planner half, T26-042): baselines, the step, the bins, the selector
// classification and the verification text.
func TestPatternBaselines(t *testing.T) {
	const from, to = int64(1795089600000), int64(1795093200000) // 12:00–13:00
	for _, c := range []struct {
		b      Baseline
		lo, hi int64
	}{
		{BaselinePrev, 1795086000000, from},
		{Baseline1d, from - 86_400_000, to - 86_400_000},
		{Baseline7d, from - 604_800_000, to - 604_800_000},
	} {
		lo, hi := BaselineWindow(c.b, from, to)
		if lo != c.lo || hi != c.hi {
			t.Errorf("%s: [%d, %d), want [%d, %d)", c.b, lo, hi, c.lo, c.hi)
		}
		if b, ok := ParseBaseline(string(c.b)); !ok || b != c.b {
			t.Errorf("ParseBaseline(%q) = %q, %v", c.b, b, ok)
		}
	}
	for _, s := range []string{"", "2d", "PREV", "7D"} {
		if _, ok := ParseBaseline(s); ok {
			t.Errorf("ParseBaseline(%q) accepted", s)
		}
	}
}

func TestPatternStep(t *testing.T) {
	for _, c := range []struct{ from, to, step int64 }{
		{0, 3_600_000, 60_000},       // 1 h: 60 s
		{0, 600_000, 10_000},         // 10 min: 10 s
		{0, 60_000, 10_000},          // 1 min: the 10 s floor
		{0, 1, 10_000},               // 1 ms
		{0, 3_600_001, 70_000},       // a ms over: ⌈60.000017 s / 10 s⌉ × 10 s
		{0, 86_400_000, 1_440_000},   // 1 day: 24 min
		{0, 604_800_000, 10_080_000}, // 7 days: 168 min
		{5, 21_600_005, 360_000},     // the length counts, not the ends
	} {
		if got := PatternStepMs(c.from, c.to); got != c.step {
			t.Errorf("PatternStepMs(%d, %d) = %d, want %d", c.from, c.to, got, c.step)
		}
	}
}

func TestPatternBins(t *testing.T) {
	const from, to = int64(1795089600000), int64(1795093200000)
	for _, c := range []struct {
		t   int64
		bin int
	}{
		{from, 0}, {from + 59_999, 0}, {from + 60_000, 1}, {from + 22*60_000, 22}, {to - 1, 59},
		// Samples outside W (a step-aligned first sample, or one at the end) fold onto the edges.
		{from - 30_000, 0}, {to, 59}, {to + 60_000, 59},
	} {
		if got := BinOf(c.t, from, to); got != c.bin {
			t.Errorf("BinOf(from+%d) = %d, want %d", c.t-from, got, c.bin)
		}
	}
	// An uneven window: bin ⌊(t − from) × 60 / (to − from)⌋ without overflow at the end of time.
	if got := BinOf(9_223_372_036_853, 0, 9_223_372_036_854); got != 59 {
		t.Errorf("BinOf at the end of time = %d", got)
	}
}

func TestPatternSelectorOnly(t *testing.T) {
	for _, c := range []struct {
		text  string
		only  bool
		first string
	}{
		{`{app="x"}`, true, `{app="x"}`},
		{" \n\t{app=\"x\", env=~\"p.*\"}\n ", true, `{app="x", env=~"p.*"}`},
		{`{app="x"} |= "err"`, false, `{app="x"}`},
		{`{app="x"} | json`, false, `{app="x"}`},
		{`rate({app="x"}[5m])`, false, `{app="x"}`},
		{`sum(count_over_time({a="1"}[1m])) / sum(count_over_time({b="2"}[1m]))`, false, `{a="1"}`},
		{`{app="x"`, false, ``},
		{`{app="}"}`, true, `{app="}"}`},
	} {
		cl := Classify(c.text)
		if got := SelectorOnly(c.text, cl); got != c.only {
			t.Errorf("SelectorOnly(%q) = %v, want %v", c.text, got, c.only)
		}
		got, ok := FirstSelector(c.text, cl)
		if got != c.first || ok != (c.first != "") {
			t.Errorf("FirstSelector(%q) = %q, %v, want %q", c.text, got, ok, c.first)
		}
	}
}

func TestVerifyQuery(t *testing.T) {
	for _, c := range []struct {
		text, frag string
		rangeMs    int64
		want       string
	}{
		{`{app="x"}`, "timeout calling payments after", 3_600_000,
			`sum(count_over_time({app="x"} |~ "timeout[\\s\\v]+calling[\\s\\v]+payments[\\s\\v]+after" [1h]))`},
		{`{app="x"} |= "err"`, `say "hi" \ now`, 86_400_000,
			`sum(count_over_time({app="x"} |= "err" |~ "say[\\s\\v]+\"hi\"[\\s\\v]+\\\\[\\s\\v]+now" [1d]))`},
		{`{app="x"}`, "tab\there\nnl", 3_600_001,
			`sum(count_over_time({app="x"} |~ "tab[\\s\\v]+here[\\s\\v]+nl" [3600001ms]))`},
		{`{app="x"}`, "héllo", 600_000, `sum(count_over_time({app="x"} |~ "héllo" [10m]))`},
		{`{app="x"}`, "a.b (c)", 600_000, `sum(count_over_time({app="x"} |~ "a\\.b[\\s\\v]+\\(c\\)" [10m]))`},
	} {
		got := VerifyQuery(c.text, c.frag, c.rangeMs)
		if got != c.want {
			t.Errorf("VerifyQuery(%q, %q) = %s, want %s", c.text, c.frag, got, c.want)
		}
	}
}

// The fragment's regex matches every white-space form TemplateOf normalises, and only the
// fragment's literal text (T26-042, review #375 r1).
func TestFragmentRegex(t *testing.T) {
	const frag = "timeout calling payments (x.y)"
	re, err := regexp.Compile(FragmentRegex(frag))
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{
		"timeout calling payments (x.y) after 15ms",
		"timeout  calling\tpayments \v\f\r\n (x.y)",
		"at 12:00 timeout calling payments (x.y)",
	} {
		if !re.MatchString(line) {
			t.Errorf("%q: no match", line)
		}
	}
	for _, line := range []string{"timeout calling payments (xay)", "timeoutcalling payments (x.y)", "Timeout calling payments (x.y)"} {
		if re.MatchString(line) {
			t.Errorf("%q: matched", line)
		}
	}
}
