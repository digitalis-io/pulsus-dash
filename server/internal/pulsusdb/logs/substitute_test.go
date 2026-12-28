package logs

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

// unit:plan-parity (logs) FuzzEncodeDQ: a value written into a "…" string reads back as itself,
// and an ASCII-only value is written as strconv.Quote writes it (plan #116 §4.2).
func FuzzEncodeDQ(f *testing.F) {
	for _, s := range []string{"\n", "\x00\x7f", "  ", "ü€😀", "`", `x"y\`, "x\ty", "x\x01y"} {
		f.Add(s)
	}
	if fx, err := readFixture(); err == nil {
		for _, c := range fx.Plan {
			for _, v := range c.Inputs.Vars {
				f.Add(v.Text)
			}
		}
	}
	f.Fuzz(func(t *testing.T, v string) {
		if !utf8.ValidString(v) {
			t.Skip()
		}
		e := encodeDQ(v)
		if got, err := strconv.Unquote(`"` + e + `"`); err != nil || got != v {
			t.Fatalf("Unquote(encodeDQ(%q)) = %q, %v", v, got, err)
		}
		if len(e) != encodedDQLen(v) {
			t.Fatalf("encodedDQLen(%q) = %d, want %d", v, encodedDQLen(v), len(e))
		}
		if isASCII(v) {
			if q := strconv.Quote(v); e != strings.TrimSuffix(strings.TrimPrefix(q, `"`), `"`) {
				t.Fatalf("encodeDQ(%q) = %q, strconv.Quote gives %s", v, e, q)
			}
		}
	})
}

// TestRegexVars (logs): a listed variable as the whole value of `=` in a stream selector with
// several values or All is written `=~`; one value keeps `=`; line filters, label-filter stages
// and partial values are rule.fanout.partialUse (T16-034).
func TestRegexVars(t *testing.T) {
	vals := []string{"a.b", "c|d", "e(f"}
	multi := vars.Value{Values: vals}
	one := vars.Value{Values: []string{"a.b"}}
	all := "prod-.+"
	allV := vars.Value{All: &all}
	group := "(?-i:(?:" + regexp.QuoteMeta("a.b") + "|" + regexp.QuoteMeta("c|d") + "|" + regexp.QuoteMeta("e(f") + "))"
	dq := func(s string) string { return strings.TrimSuffix(strings.TrimPrefix(strconv.Quote(s), `"`), `"`) }
	plan := func(q string, v vars.Value, listed bool) (Planned, *PlanError) {
		in := Inputs{Query: q, Vars: map[string]vars.Value{"v": v, "w": multi}, Kind: KindInstant, StepMs: 15_000}
		if listed {
			in.RegexVars = []string{"v"}
		}
		return Plan(in)
	}
	for _, c := range []struct {
		q    string
		v    vars.Value
		want string
	}{
		{`{app="x", l="$v"}`, multi, `{app="x", l=~"` + dq(group) + `"}`},
		{`{app="x", l="${v}"} |= "e"`, multi, `{app="x", l=~"` + dq(group) + `"} |= "e"`},
		{"{l=`$v`}", multi, "{l=~`" + group + "`}"},
		{`{l="$v"}`, one, `{l="a.b"}`},
		{`{l="$v"}`, allV, `{l=~"prod-.+"}`},
		{`{l=~"$v"}`, multi, `{l=~"` + dq(group) + `"}`},
		{`sum by (l) (count_over_time({l="$v"}[$__interval]))`, multi, `sum by (l) (count_over_time({l=~"` + dq(group) + `"}[15s]))`},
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
	for _, q := range []string{`{l="prod.$v"}`, `{l=~"prod.$v"}`, `{l="${v}-x"}`, `{l!="$v"}`, `{l!~"$v"}`,
		`{a="b"} |= "$v"`, `{a="b"} |~ "$v"`, `{a="b"} | l="$v"`, `{a="b"} | json | l=~"$v"`} {
		for _, v := range []vars.Value{one, multi} {
			_, err := plan(q, v, true)
			if err == nil || len(err.Fields) == 0 || err.Fields[0].MessageKey != "rule.fanout.partialUse" {
				t.Errorf("%s %+v: %+v, want rule.fanout.partialUse", q, v, err)
			}
		}
	}
	if _, err := plan(`{l="$w"}`, one, true); err == nil || err.Fields[0].MessageKey != "variable.unrepresentable" {
		t.Errorf("unlisted w in =: %+v, want variable.unrepresentable", err)
	}
	if _, err := plan(`{l="$v"}`, multi, false); err == nil || err.Fields[0].MessageKey != "variable.unrepresentable" {
		t.Errorf("panel v in =: %+v, want variable.unrepresentable", err)
	}
}

// TestVarUses (logs): stream-selector matchers only are whole uses.
func TestVarUses(t *testing.T) {
	for _, c := range []struct {
		q    string
		want []VarUse
	}{
		{`{l="$v"}`, []VarUse{{Offset: 4, Whole: true, Op: "="}}},
		{`{l=~"${v}"} |= "$v" | l="$v"`, []VarUse{{Offset: 5, Whole: true, Op: "=~"}, {Offset: 16, Whole: false}, {Offset: 25, Whole: false}}},
		{`{l="p$v"}`, []VarUse{{Offset: 5, Whole: false}}},
		{`{l="$vv"}`, nil},
	} {
		if got := VarUses(c.q, "v"); !slices.Equal(got, c.want) {
			t.Errorf("VarUses(%s) = %+v, want %+v", c.q, got, c.want)
		}
	}
}
