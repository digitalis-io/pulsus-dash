package logfields

import (
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

type line = []pulsusdb.LogField

func meta(name, v string) pulsusdb.LogField {
	return pulsusdb.LogField{Name: name, Source: pulsusdb.SourceMetadata, Value: v}
}

func parsed(name, v string) pulsusdb.LogField {
	return pulsusdb.LogField{Name: name, Source: pulsusdb.SourceLine, Parser: pulsusdb.ParserJSON, Path: []string{name}, Value: v}
}

func tally(n int, f func(i int) line) *Tally {
	t := &Tally{}
	for i := range n {
		t.Add([]pulsusdb.SampleLine{{Fields: f(i)}})
	}
	return t
}

func names(fs []Field) string {
	var out []string
	for _, f := range fs {
		out = append(out, f.Name)
	}
	return strings.Join(out, " ")
}

func TestFieldsOrderAndCounts(t *testing.T) {
	ta := tally(100, func(i int) line {
		l := line{parsed("env", "prod"), parsed("trace", fmt.Sprint("t", i)), parsed("status", fmt.Sprint(200+100*(i%3))),
			parsed("method", []string{"GET", "PUT"}[i%2]), meta("detected_level", []string{"info", "error", "info", "unknown"}[i%4]), parsed("took", fmt.Sprintf("%d.5", i))}
		if i%10 == 0 {
			l = append(l, parsed("retry", fmt.Sprint(i%20 == 0)))
		}
		return l
	})
	fs, more := ta.Fields(2)
	if got := names(fs); got != "detected_level method status took trace retry env" || more {
		t.Fatalf("%s %v", got, more)
	}
	st := fs[2]
	if st.Type != "int" || st.Distinct != 3 || st.Lines != 100 || *st.Min != 200 || *st.Max != 400 || len(st.Values) != 2 || st.Values[0] != (Value{"200", 34}) ||
		st.Path[0] != "status" || st.Parsers[0] != pulsusdb.ParserJSON || st.IDLike() {
		t.Errorf("%+v", st)
	}
	if fs[3].Type != "float" || !fs[3].IDLike() || fs[5].Type != "boolean" || fs[4].Min != nil {
		t.Errorf("%+v", fs[3:])
	}
	if k, n, ok := ta.Level(); !ok || n != 75 || k != (Key{"detected_level", pulsusdb.SourceMetadata}) {
		t.Errorf("level %v %d %v", k, n, ok)
	}
}

func TestLevelIsWhereItIsKnown(t *testing.T) {
	for _, c := range []struct {
		l    line
		want string
	}{
		{line{meta("detected_level", "unknown"), parsed("level", "ERROR")}, "level line"},
		{line{meta("detected_level", "error"), parsed("level", "error")}, "detected_level metadata"},
		{line{{Name: "level", Source: pulsusdb.SourceLabel, Value: "warn"}, meta("detected_level", "warn")}, "level label"},
		{line{parsed("level", "42")}, ""},
	} {
		k, _, ok := tally(3, func(int) line { return c.l }).Level()
		if got := strings.TrimSpace(k.Name + " " + string(k.Source)); got != c.want || ok != (c.want != "") {
			t.Errorf("%v: %q", c.l, got)
		}
	}
}

func TestFieldOfSeveralSourcesAndPlaces(t *testing.T) {
	ta := tally(10, func(i int) line {
		if i < 3 {
			return line{meta("a", "1")}
		}
		x := parsed("a", strings.Repeat("v", 100*i))
		if i == 9 {
			x.Path, x.Parser = []string{"b", "a"}, pulsusdb.ParserLogfmt
		}
		return line{x}
	})
	f, ok := ta.Field("a", "", 50)
	if !ok || f.Source != pulsusdb.SourceLine || f.Path != nil || len(f.Parsers) != 2 || f.Distinct != 7 || len(f.Values) != 0 {
		t.Errorf("%+v", f) // values of 300 bytes and more are counted, not listed
	}
	if f, ok = ta.Field("a", pulsusdb.SourceMetadata, 50); !ok || f.Lines != 3 || f.Type != "int" {
		t.Errorf("%+v", f)
	}
	if _, ok = ta.Field("b", "", 1); ok {
		t.Error("a field that isn't there")
	}
}

func TestFieldsAreBounded(t *testing.T) {
	ta := tally(20, func(i int) line {
		var l line
		for j := range 100 {
			l = append(l, parsed(fmt.Sprintf("f%d", 100*i+j), "x"))
		}
		return l
	})
	if fs, more := ta.Fields(5); len(fs) != MaxFields || !more || len(ta.keys) != maxKeys {
		t.Errorf("%d of %d fields, more %v", len(fs), len(ta.keys), more)
	}
}

func TestCompareRanks(t *testing.T) {
	ref := tally(1000, func(i int) line {
		return line{parsed("upstream", []string{"payments", "stock"}[min(1, i%10)]), parsed("status", "200"), parsed("id", fmt.Sprint(i))}
	})
	sel := tally(500, func(i int) line {
		l := line{parsed("upstream", []string{"stock", "payments"}[min(1, i%5)]), parsed("status", "200"), parsed("id", fmt.Sprint("x", i))}
		if i%2 == 0 {
			l = append(l, parsed("error", fmt.Sprint("e", i))) // no value repeats: the field is the news
		}
		return l
	})
	ds, enough, _ := Compare(sel, ref)
	if !enough || len(ds) != 3 {
		t.Fatalf("%v %+v", enough, ds)
	}
	if d := ds[0]; d.Field.Name != "upstream" || *d.Value != "payments" || d.Sel != 400 || d.Ref != 100 || d.SelS != 0.8 || d.RefS != 0.1 {
		t.Errorf("%+v", d)
	}
	if d := ds[2]; d.Field.Name != "error" || d.Value != nil || d.Sel != 250 || d.Ref != 0 {
		t.Errorf("%+v", d)
	}
}

func TestCompareSmallNumbersAreNoFindings(t *testing.T) {
	ok := func(share float64) func(int) line {
		return func(i int) line { return line{parsed("a", fmt.Sprint(float64(i%10) < 10*share))} }
	}
	if ds, enough, _ := Compare(tally(29, ok(1)), tally(1000, ok(0))); enough || ds != nil {
		t.Errorf("29 lines: %v", ds)
	}
	if ds, enough, _ := Compare(tally(40, ok(0.3)), tally(40, ok(0.1))); !enough || len(ds) != 0 {
		t.Errorf("12 of 40 against 4 of 40: %+v", ds)
	}
	// The same lines on both sides, 200 fields of noise: nothing may be found.
	r := rand.New(rand.NewPCG(1, 2)) // #nosec G404 -- made-up lines
	noise := func(int) line {
		var l line
		for f := range 200 {
			l = append(l, parsed(fmt.Sprint("f", f), fmt.Sprint(r.IntN(2+f%9))))
		}
		return l
	}
	if ds, _, _ := Compare(tally(1000, noise), tally(1000, noise)); len(ds) != 0 {
		t.Errorf("%d findings in noise: %+v", len(ds), ds)
	}
}

// A field that isn't counted for want of room is not one that went.
func TestCompareWithMoreFieldsThanAreCounted(t *testing.T) {
	burst := tally(1000, func(i int) line {
		if i < 500 {
			var l line
			for f := range 5 {
				l = append(l, parsed(fmt.Sprintf("k%d_%d", i, f), "1"))
			}
			return l
		}
		return line{parsed("svc", "a")}
	})
	ref := tally(1000, func(i int) line { return line{parsed([]string{"svc", "other"}[i%2], "a")} })
	if !burst.More {
		t.Fatal("no field was left out")
	}
	for _, both := range [][2]*Tally{{burst, ref}, {ref, burst}} {
		if ds, enough, _ := Compare(both[0], both[1]); !enough || len(ds) != 0 {
			t.Errorf("%+v", ds)
		}
	}
}
