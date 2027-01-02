package prom

import (
	"math"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// unit:top-select (T07-043): the highest over the range in upstream order, a NaN last, or the series
// asked for by their keys.
func TestSelectTop(t *testing.T) {
	src := func() Stream {
		ss := []*pulsusdb.Series{}
		for i, v := range []float64{1, 9, 5, 7} {
			ss = append(ss, &pulsusdb.Series{Key: uint64(i + 1), Values: []float64{v, 0}, Present: []bool{true, i != 3}, //nolint:gosec // a small number
				Labels: []pulsusdb.Label{{Name: "i", Value: string(rune('a' + i))}}})
		}
		// One without a value in the range doesn't count.
		ss = append(ss, &pulsusdb.Series{Key: 5, Values: []float64{99, 99}, Present: []bool{false, false}, Labels: []pulsusdb.Label{{Name: "i", Value: "e"}}})
		return &seriesStream{ss: ss, comp: pulsusdb.Completeness{Truncated: true}}
	}
	for _, c := range []struct {
		name string
		top  Top
		want string
	}{
		{"mean", Top{K: 2, By: RankMean}, "bd"}, // b 4.5, d 7
		{"max", Top{K: 2, By: RankMax}, "bd"},
		{"last", Top{K: 1, By: RankLast}, "d"},
		{"a tie goes to the labels that sort first", Top{K: 2, By: RankLast}, "ad"},
		{"more than there are", Top{K: 9, By: RankMean}, "abcd"},
		{"kept", Top{K: 1, By: RankMean, Keep: map[uint64]struct{}{1: {}, 3: {}, 99: {}}}, "ac"},
		{"none kept", Top{K: 1, By: RankMean, Keep: map[uint64]struct{}{}}, ""},
	} {
		out, n, err := SelectTop(src(), c.top)
		if err != nil || n != 4 || !out.Completeness().Truncated {
			t.Fatalf("%s: n %d, %v", c.name, n, err)
		}
		var got strings.Builder
		for {
			s, err := out.Next()
			if err != nil {
				break
			}
			got.WriteString(s.Labels[0].Value)
		}
		if got.String() != c.want {
			t.Errorf("%s: %q, want %q", c.name, got.String(), c.want)
		}
	}
}

// unit:top-select: a moment without a number (0/0 while nothing comes in) doesn't put a series last, an infinity counts.
func TestSelectTopNaN(t *testing.T) {
	nan, inf := math.NaN(), math.Inf(1)
	for by, want := range map[RankBy]string{RankMean: "ad", RankMax: "ad", RankP95: "ad", RankLast: "ad"} {
		ss := []*pulsusdb.Series{}
		for i, v := range [][]float64{{90, nan, 90}, {1, 1, 1}, {2, 2, 2}, {3, inf, inf}, {nan, nan, nan}} {
			ss = append(ss, &pulsusdb.Series{Key: uint64(i + 1), Values: v, Present: []bool{true, true, true}, //nolint:gosec // a small number
				Labels: []pulsusdb.Label{{Name: "i", Value: string(rune('a' + i))}}})
		}
		out, n, err := SelectTop(&seriesStream{ss: ss}, Top{K: 2, By: by})
		if err != nil || n != 5 {
			t.Fatalf("%s: n %d, %v", by, n, err)
		}
		var got strings.Builder
		for {
			s, err := out.Next()
			if err != nil {
				break
			}
			got.WriteString(s.Labels[0].Value)
		}
		if got.String() != want {
			t.Errorf("%s: %q, want %q", by, got.String(), want)
		}
	}
}

// unit:top-texts: what the source is asked when it chooses parses, also after a comment, and a
// position in it is that in the raw text.
func TestTopTexts(t *testing.T) {
	for _, raw := range []string{"up", "a / b # why", "x or y", "rate(a[5m] offset 1h)", "topk by (p) (3, a)", "up @ end()"} {
		p, pe := Plan(Inputs{Query: raw, Kind: KindRange, StepMs: 60_000, RangeMs: 3_600_000}, nil)
		if pe != nil {
			t.Fatal(pe)
		}
		for by := range overTime {
			at, ok := p.TopAsOf(Top{K: 60, By: by}, 1_767_225_600_000, 3_600_000, 60_000)
			if _, err := promParser.ParseExpr(at.Query); !ok || err != nil {
				t.Errorf("%s by %s: %q: %v", raw, by, at.Query, err)
			}
		}
		each, ok := p.TopAtEach(60)
		if _, err := promParser.ParseExpr(each.Query); !ok || err != nil {
			t.Errorf("%s: %q: %v", raw, each.Query, err)
		}
		if got, ok := each.ToSource(strings.Index(each.Query, raw) + 1); !ok || got != 1 {
			t.Errorf("%s: position %d %v, want 1", raw, got, ok)
		}
	}
	p, _ := Plan(Inputs{Query: "up", Kind: KindRange, StepMs: 60_000, RangeMs: 3_600_000}, nil)
	at, _ := p.TopAsOf(Top{K: 60, By: RankMean}, 1_767_225_600_000, 3_600_000, 60_000)
	if want := "(up\n) and topk(60, avg_over_time(((up\n) <= +Inf)[1h:1m] @ 1767225600.000))"; at.Query != want || at.Bytes != len(want) {
		t.Errorf("%q, want %q", at.Query, want)
	}
	long, _ := Plan(Inputs{Query: "x + " + strings.Repeat("1", MaxSentBytes-8), Kind: KindRange, StepMs: 60_000, RangeMs: 3_600_000}, nil)
	if _, ok := long.TopAtEach(60); ok {
		t.Error("a text that is too long is sent")
	}
}
