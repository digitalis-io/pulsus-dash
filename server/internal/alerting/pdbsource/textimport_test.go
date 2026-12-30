package pdbsource_test

import (
	"encoding/json"
	"math/rand/v2"
	"os"
	"regexp"
	"regexp/syntax"
	"strconv"
	"strings"
	"testing"
	"unicode"

	logplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/logs"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

// unit:import-text-places (Go; #888, SRF-017): random patterns of a source with a text box in them, of which the import
// made a text variable without a note (wire/fixtures/plan/text-import.json). With the saved text, and with a word typed
// later, the planned query finds what the source's expression finds: both are tried on lines that one of them describes,
// whole and with parts missing. A row whose source is no expression has nothing to compare.
func TestImportTextPlaces(t *testing.T) {
	b, err := os.ReadFile("../../../../wire/fixtures/plan/text-import.json")
	if err != nil {
		t.Fatal(err)
	}
	var rows []struct {
		Source string                `json:"source"`
		Ours   string                `json:"ours"`
		Vars   map[string]vars.Value `json:"vars"`
	}
	if err := json.Unmarshal(b, &rows); err != nil {
		t.Fatal(err)
	}
	const start = `{app="a"} |~ `
	rnd := rand.New(rand.NewPCG(888, 5)) //nolint:gosec // a fixed seed: the same lines each time
	compared, found, wrong := 0, 0, 0
	for _, r := range rows {
		want, ok := expression(r.Source)
		if !ok {
			continue
		}
		p, planErr := logplan.Plan(logplan.Inputs{Query: start + r.Ours, Vars: r.Vars, Kind: logplan.KindRange, StepMs: 15_000})
		if planErr != nil {
			t.Errorf("%s as %s: %s", r.Source, r.Ours, planErr.Message)
			continue
		}
		got, ok := expression(strings.TrimPrefix(p.Query, start))
		if !ok {
			t.Errorf("%s is sent as %s, which is no expression", r.Source, p.Query)
			continue
		}
		compared++
		for i := range 120 {
			re := want
			if i%2 == 1 {
				re = got
			}
			line := described(t, re, rnd)
			if w, g := want.MatchString(line), got.MatchString(line); w != g {
				wrong++
				t.Errorf("%s is sent as %s: %q is found %v, not %v", r.Source, p.Query, line, g, w)
				break
			} else if w {
				found++
			}
		}
	}
	if compared < 700 || found < 20_000 {
		t.Errorf("%d of %d compared, %d lines found: the fixture says little", compared, len(rows), found)
	}
	t.Logf("%d of %d compared, %d lines found, %d differ", compared, len(rows), found, wrong)
}

// expression is the regular expression of one string literal, as a query has it.
func expression(literal string) (*regexp.Regexp, bool) {
	s, err := strconv.Unquote(literal)
	if err != nil {
		return nil, false
	}
	re, err := regexp.Compile(s)
	return re, err == nil
}

// described is a random line that re describes, sometimes with a character less or in another case.
func described(t *testing.T, re *regexp.Regexp, rnd *rand.Rand) string {
	t.Helper()
	x, err := syntax.Parse(re.String(), syntax.Perl)
	if err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	var walk func(x *syntax.Regexp)
	walk = func(x *syntax.Regexp) {
		times := func(lo, hi int) {
			if hi < 0 {
				hi = lo + 2
			}
			for range lo + rnd.IntN(hi-lo+1) {
				walk(x.Sub[0])
			}
		}
		switch x.Op {
		case syntax.OpLiteral:
			for _, r := range x.Rune {
				b.WriteRune(r)
			}
		case syntax.OpCharClass:
			if n := len(x.Rune) / 2; n > 0 {
				i := 2 * rnd.IntN(n)
				b.WriteRune(x.Rune[i] + rnd.Int32N(min(x.Rune[i+1]-x.Rune[i]+1, 40)))
			}
		case syntax.OpAnyChar, syntax.OpAnyCharNotNL:
			b.WriteByte("ab7x "[rnd.IntN(5)])
		case syntax.OpStar:
			times(0, 2)
		case syntax.OpPlus:
			times(1, 3)
		case syntax.OpQuest:
			times(0, 1)
		case syntax.OpRepeat:
			times(x.Min, x.Max)
		case syntax.OpAlternate:
			walk(x.Sub[rnd.IntN(len(x.Sub))])
		default:
			for _, y := range x.Sub {
				walk(y)
			}
		}
	}
	walk(x)
	rs := []rune(b.String())
	if len(rs) > 0 && rnd.IntN(3) == 0 {
		i := rnd.IntN(len(rs))
		rs = append(rs[:i], rs[i+1:]...)
	}
	if rnd.IntN(4) == 0 {
		for i := range rs {
			rs[i] = unicode.ToUpper(rs[i])
		}
	}
	return string(rs)
}
