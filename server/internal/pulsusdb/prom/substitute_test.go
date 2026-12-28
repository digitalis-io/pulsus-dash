package prom

import (
	"encoding/json"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
	"github.com/prometheus/prometheus/promql/parser"
	"github.com/prometheus/prometheus/util/strutil"
)

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

// valueSeeds are the seeds of both fuzz tests (plan #118 §5.1): the listed values and every
// fixture value.
func valueSeeds() []string {
	out := []string{"\n", "\r", "\x00\x7f", "\u00a0\u2028", "\ufffd", "ü€😀", "`", "'\"", `x"y\`}
	fx := fixture{}
	if b, err := os.ReadFile(fixturePath); err == nil {
		_ = json.Unmarshal(b, &fx)
	}
	for _, c := range fx.Plan {
		for _, v := range c.Inputs.Vars {
			out = append(out, v.Text)
		}
	}
	return out
}

// quoteForm is §4.2's strconv.Quote form of an ASCII-only v for a string opened by q.
func quoteForm(v string, q byte) string {
	dq := strings.TrimSuffix(strings.TrimPrefix(strconv.Quote(v), `"`), `"`)
	if q == '"' {
		return dq
	}
	return strings.ReplaceAll(strings.ReplaceAll(dq, `\"`, `"`), `'`, `\'`)
}

// unit:plan-parity FuzzEncodeQuoted: a value written into "…" or '…' reads back as itself by the
// upstream parser's unquote (plan #118 §4.2). go test -fuzz is not in CI; the seeds run.
func FuzzEncodeQuoted(f *testing.F) {
	for _, s := range valueSeeds() {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, v string) {
		if !utf8.ValidString(v) {
			t.Skip()
		}
		for _, q := range []byte{'"', '\''} {
			e := encodeQuoted(v, q)
			lit := string(q) + e + string(q)
			if got, err := strutil.Unquote(lit); err != nil || got != v {
				t.Fatalf("strutil.Unquote(%s) = %q, %v; want %q", lit, got, err, v)
			}
			if n := quotedLen(v, q); n != len(e) {
				t.Fatalf("quotedLen(%q, %c) = %d, want %d", v, q, n, len(e))
			}
			if strings.Contains(e, replacementRune) {
				t.Fatalf("encodeQuoted(%q, %c) = %q holds a literal U+FFFD", v, q, e)
			}
			if q == '"' {
				if got, err := strconv.Unquote(lit); err != nil || got != v {
					t.Fatalf("strconv.Unquote(%s) = %q, %v; want %q", lit, got, err, v)
				}
			}
			if isASCII(v) && e != quoteForm(v, q) {
				t.Fatalf("encodeQuoted(%q, %c) = %q, want %q", v, q, e, quoteForm(v, q))
			}
		}
	})
}

// matcherValue is the value of the matcher a of a planned query parsed by the upstream parser.
func matcherValue(t *testing.T, query string) string {
	t.Helper()
	expr, err := promParser.ParseExpr(query)
	if err != nil {
		t.Fatalf("ParseExpr(%q): %v", query, err)
	}
	vs, ok := expr.(*parser.VectorSelector)
	if !ok {
		t.Fatalf("ParseExpr(%q) is %T, want a vector selector", query, expr)
	}
	for _, m := range vs.LabelMatchers {
		if m.Name == "a" {
			return m.Value
		}
	}
	t.Fatalf("ParseExpr(%q): no matcher a", query)
	return ""
}

func wantUnrepresentable(t *testing.T, query, v string, err *PlanError) {
	t.Helper()
	if err == nil || len(err.Fields) != 1 || err.Fields[0] != (FieldError{"/vars/a", "variable.unrepresentable"}) {
		t.Fatalf("%s with %q: %+v, want variable.unrepresentable", query, v, err)
	}
}

// unit:plan-parity FuzzValueRoundTrip: the planned text parses to the value, or the value is
// refused with variable.unrepresentable where it cannot be written (plan #118 §4.1, §4.3).
func FuzzValueRoundTrip(f *testing.F) {
	for _, s := range valueSeeds() {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, v string) {
		if !utf8.ValidString(v) || len(v) > MaxValueBytes {
			t.Skip()
		}
		plan := func(q string) (Planned, *PlanError) {
			return Plan(Inputs{Query: q, Vars: map[string]vars.Value{"a": vars.Literal(v)}, Kind: KindRange, StepMs: 5000}, MetricTypes{})
		}
		for _, q := range []string{`x{a="$a"}`, `x{a='$a'}`} {
			p, err := plan(q)
			if err != nil {
				t.Fatalf("%s with %q: %v", q, v, err)
			}
			if got := matcherValue(t, p.Query); got != v {
				t.Fatalf("%s with %q: matcher value %q", q, v, got)
			}
		}
		const bq = "x{a=`$a`}"
		p, err := plan(bq)
		if strings.ContainsAny(v, "`\r") || strings.Contains(v, replacementRune) {
			wantUnrepresentable(t, bq, v, err)
		} else if err != nil {
			t.Fatalf("%s with %q: %v", bq, v, err)
		} else if got := matcherValue(t, p.Query); got != v {
			t.Fatalf("%s with %q: matcher value %q", bq, v, got)
		}
		const cm = "x # $a"
		p, err = plan(cm)
		if strings.ContainsAny(v, "\n\r") {
			wantUnrepresentable(t, cm, v, err)
			return
		}
		if err != nil {
			t.Fatalf("%s with %q: %v", cm, v, err)
		}
		expr, perr := promParser.ParseExpr(p.Query)
		if perr != nil || expr.String() != "x" {
			t.Fatalf("%s with %q: ParseExpr(%q) = %v, %v; want x", cm, v, p.Query, expr, perr)
		}
	})
}

// TestRegexVars: a listed variable (an alert rule's fan-out, T16-034) as the whole value of `=`
// with several values or All is written `=~` with the regex rendering; one value keeps `=`; every
// other use is rule.fanout.partialUse; an unlisted variable keeps today's refusal.
func TestRegexVars(t *testing.T) {
	vals := []string{"a.b", "c|d", "e(f"}
	multi := vars.Value{Values: vals}
	one := vars.Value{Values: []string{"a.b"}}
	all := "prod-.+"
	allV := vars.Value{All: &all}
	group := "(?-i:(?:" + regexp.QuoteMeta("a.b") + "|" + regexp.QuoteMeta("c|d") + "|" + regexp.QuoteMeta("e(f") + "))"
	plan := func(q string, v vars.Value, listed bool) (Planned, *PlanError) {
		in := Inputs{Query: q, Vars: map[string]vars.Value{"v": v, "w": multi}, Kind: KindInstant, StepMs: 15_000}
		if listed {
			in.RegexVars = []string{"v"}
		}
		return Plan(in, nil)
	}
	for _, c := range []struct {
		q    string
		v    vars.Value
		want string
	}{
		{`x{l="$v"}`, multi, `x{l=~"` + quoteForm(group, '"') + `"}`},
		{`x{l="${v}"}`, multi, `x{l=~"` + quoteForm(group, '"') + `"}`},
		{`x{l='$v'}`, multi, `x{l=~'` + quoteForm(group, '\'') + `'}`},
		{`x{l="$v"}`, one, `x{l="a.b"}`},
		{`x{l="$v"}`, allV, `x{l=~"prod-.+"}`},
		{`x{l=~"$v"}`, multi, `x{l=~"` + quoteForm(group, '"') + `"}`},
		{`x{l=~"$v"}`, allV, `x{l=~"prod-.+"}`},
		{`x{k="a", l = "$v"}`, multi, `x{k="a", l =~ "` + quoteForm(group, '"') + `"}`},
	} {
		p, err := plan(c.q, c.v, true)
		if err != nil || p.Query != c.want {
			t.Errorf("%s %+v: %q, %v; want %q", c.q, c.v, p.Query, err, c.want)
			continue
		}
		if tilde := strings.Index(p.Query, "=~"); tilde >= 0 && !strings.Contains(c.q, "=~") {
			if raw, ok := p.ToSource(tilde + 1); ok {
				t.Errorf("%s: the added ~ maps to raw byte %d, want none", c.q, raw)
			}
		}
	}
	// The group matches the three values only (RE2, anchored as PulsusDB anchors a matcher).
	re := regexp.MustCompile("^(?:" + group + ")$")
	for _, s := range []string{"a.b", "c|d", "e(f"} {
		if !re.MatchString(s) {
			t.Errorf("group does not match %q", s)
		}
	}
	for _, s := range []string{"axb", "c", "d", "e(", "ef", "a.bc|d"} {
		if re.MatchString(s) {
			t.Errorf("group matches %q", s)
		}
	}
	for _, q := range []string{`x{l="prod.$v"}`, `x{l=~"prod.$v"}`, `x{l="${v}-x"}`, `x{l!="$v"}`, `x{l!~"$v"}`,
		`x{l="a"} + $v`, `label_replace(x, "d", "$v", "s", ".*")`} {
		for _, v := range []vars.Value{one, multi} {
			_, err := plan(q, v, true)
			if err == nil || len(err.Fields) == 0 || err.Fields[0].MessageKey != "rule.fanout.partialUse" {
				t.Errorf("%s %+v: %+v, want rule.fanout.partialUse", q, v, err)
			}
		}
	}
	// Unlisted: today's refusal, and panels (no RegexVars) are unchanged.
	if _, err := plan(`x{l="$w"}`, one, true); err == nil || err.Fields[0].MessageKey != "variable.unrepresentable" {
		t.Errorf("unlisted w in =: %+v, want variable.unrepresentable", err)
	}
	if _, err := plan(`x{l="$v"}`, multi, false); err == nil || err.Fields[0].MessageKey != "variable.unrepresentable" {
		t.Errorf("panel v in =: %+v, want variable.unrepresentable", err)
	}
	if p, err := plan(`x{l="prod.$v"}`, one, false); err != nil || p.Query != `x{l="prod.a.b"}` {
		t.Errorf("panel prod.$v: %q, %v", p.Query, err)
	}
}

// TestVarUses: the uses of a variable and whether each is the whole value of a positive matcher.
func TestVarUses(t *testing.T) {
	for _, c := range []struct {
		q    string
		want []VarUse
	}{
		{`x{l="$v"}`, []VarUse{{Offset: 5, Whole: true, Op: "="}}},
		{`x{l=~"${v}"} / y{m="$v", n!="$v"}`, []VarUse{{Offset: 6, Whole: true, Op: "=~"}, {Offset: 20, Whole: true, Op: "="}, {Offset: 29, Whole: false}}},
		{`x{l="p$v"} + $v # $v`, []VarUse{{Offset: 6, Whole: false}, {Offset: 13, Whole: false}, {Offset: 18, Whole: false}}},
		{`x{l="$vv"}`, nil},
		{`x{l="\$v"}`, nil},
	} {
		if got := VarUses(c.q, "v"); !slices.Equal(got, c.want) {
			t.Errorf("VarUses(%s) = %+v, want %+v", c.q, got, c.want)
		}
	}
}
