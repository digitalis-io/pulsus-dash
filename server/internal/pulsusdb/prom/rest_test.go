package prom

import (
	"fmt"
	"math"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// three are a, b and c over four steps: one that is missing, one without a number, both infinities.
func three() Stream {
	nan, inf := math.NaN(), math.Inf(1)
	ts := []int64{0, 15_000, 30_000, 45_000}
	var ss []*pulsusdb.Series
	for i, s := range []struct {
		v []float64
		p []bool
	}{
		{[]float64{1, nan, 0, -inf}, []bool{true, true, false, true}},
		{[]float64{2, nan, 0, inf}, []bool{true, true, false, true}},
		{[]float64{-9, 4, 0, 1}, []bool{true, false, false, true}},
	} {
		ss = append(ss, &pulsusdb.Series{Key: uint64(i + 1), Timestamps: ts, Values: s.v, Present: s.p, //nolint:gosec // a small number
			Labels: []pulsusdb.Label{{Name: "i", Value: string(rune('a' + i))}}})
	}
	return &seriesStream{ss: ss}
}

// asText is every series of s: its labels, then its values, `_` where there is none.
func asText(t *testing.T, s Stream) string {
	t.Helper()
	var b strings.Builder
	if _, err := each(s, func(x *pulsusdb.Series) {
		for _, l := range x.Labels {
			b.WriteString(l.Value)
		}
		for i, v := range x.Values {
			if x.Present[i] {
				fmt.Fprintf(&b, " %v", v)
			} else {
				b.WriteString(" _")
			}
		}
		b.WriteByte('\n')
	}); err != nil {
		t.Fatal(err)
	}
	return b.String()
}

// unit:top-rest (T07-044): the highest, the average and the lowest of all series at each step. A moment without a number
// counts for nothing beside one, and stays one where there is none; a step that no series has isn't there.
func TestSelectRange(t *testing.T) {
	out, n, err := SelectRange(three())
	if err != nil || n != 3 {
		t.Fatalf("n %d, %v", n, err)
	}
	if got, want := asText(t, out), "highest 2 NaN _ +Inf\naverage -2 NaN _ NaN\nlowest -9 NaN _ -Inf\n"; got != want {
		t.Errorf("%s, want %s", got, want)
	}
	if out, n, err = SelectRange(&seriesStream{}); err != nil || n != 0 || asText(t, out) != "" {
		t.Errorf("of nothing: %d, %v", n, err)
	}
}

// unit:top-rest: the last series is what those left out add up to; none where nothing is left out, or not all was given.
func TestSelectTopRest(t *testing.T) {
	out, n, err := SelectTop(three(), Top{K: 1, By: RankMax, Rest: RestSum})
	if err != nil || n != 3 || Held(out) != 1 || !HasRest(out) {
		t.Fatalf("n %d, held %d, %v", n, Held(out), err)
	}
	if got, want := asText(t, out), "b 2 NaN _ +Inf\n -8 NaN _ -Inf\n"; got != want {
		t.Errorf("%s, want %s", got, want)
	}
	if out, _, _ = SelectTop(three(), Top{K: 3, By: RankMax, Rest: RestSum}); HasRest(out) || Held(out) != 3 {
		t.Error("a sum of nothing")
	}
	if out, _, _ = SelectTop(three(), Top{K: 1, By: RankMax}); HasRest(out) {
		t.Error("a sum that nobody asked for")
	}
	cut := three().(*seriesStream) //nolint:forcetypeassert // made above
	cut.comp.Truncated = true
	if out, _, _ = SelectTop(cut, Top{K: 1, By: RankMax, Rest: RestSum}); HasRest(out) {
		t.Error("a sum of a part")
	}
	// Of a top of the text, by its own order and after what is done with it.
	r := Rank{Op: "bottomk", K: 3, By: RankLast, Wraps: []Wrap{{Op: WrapMul, C: 10}}}
	ranked, _, _, kept, err := SelectRankedMost(three(), r, 1, true)
	if err != nil || kept != 3 || Held(ranked) != 1 {
		t.Fatalf("kept %d, %v", kept, err)
	}
	if got, want := asText(t, ranked), "a 10 NaN _ -Inf\n -70 NaN _ +Inf\n"; got != want {
		t.Errorf("%s, want %s", got, want)
	}
}

// unit:top-rest: what a source is asked for a range parses, and its answer is taken apart whatever its order.
func TestRangeAtSource(t *testing.T) {
	for _, raw := range []string{"up", "a / b # why", "x or y", "topk by (p) (3, a)"} {
		p, pe := Plan(Inputs{Query: raw, Kind: KindRange, StepMs: 60_000, RangeMs: 3_600_000}, nil)
		if pe != nil {
			t.Fatal(pe)
		}
		at, ok := p.RangeAtSource()
		if _, err := promParser.ParseExpr(at.Query); !ok || err != nil {
			t.Errorf("%s: %q: %v", raw, at.Query, err)
		}
		if got, ok := at.ToSource(strings.Index(at.Query, raw) + 1); !ok || got != 1 {
			t.Errorf("%s: position %d %v, want 1", raw, got, ok)
		}
	}
	long, _ := Plan(Inputs{Query: "x + " + strings.Repeat("1", MaxSentBytes/2), Kind: KindRange, StepMs: 60_000, RangeMs: 3_600_000}, nil)
	if _, ok := long.RangeAtSource(); ok {
		t.Error("a text that is too long is sent")
	}
	var ss []*pulsusdb.Series
	for _, x := range []struct {
		side string
		v    float64
	}{{"lowest", 1}, {"count", 27_000}, {"highest", 9}, {"average", 5}} {
		ss = append(ss, &pulsusdb.Series{Timestamps: []int64{0}, Values: []float64{x.v}, Present: []bool{true}, Labels: []pulsusdb.Label{{Name: "range", Value: x.side}}})
	}
	out, n, err := SidesOf(&seriesStream{ss: ss})
	if got := asText(t, out); err != nil || n != 27_000 || got != "highest 9\naverage 5\nlowest 1\n" {
		t.Errorf("%d, %v: %s", n, err, got)
	}
}
