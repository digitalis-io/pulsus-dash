package prom

import (
	"errors"
	"io"
	"math"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

// unit:stable-topk-detect (SRF-079, T07-032): the spine, the rewrite and the declines (plan #543
// §3.1).
func TestStableTopKDetect(t *testing.T) {
	g := func(ls ...string) []string { return ls }
	cases := []struct {
		raw, sent string
		rank      *Rank
		decline   RankDecline
	}{
		{"topk(10, x)", "x", &Rank{Op: "topk", K: 10, By: RankMean}, ""},
		{"sort_desc(bottomk(3, x))", "x", &Rank{Op: "bottomk", K: 3, By: RankMean, Wraps: []Wrap{{Op: WrapSortDesc}}}, ""},
		{"1 - topk(5, a / b)", "a / b", &Rank{Op: "topk", K: 5, By: RankMean, Wraps: []Wrap{{Op: WrapSub, C: 1, ScalarLeft: true}}}, ""},
		{"-1 * topk by (ns) (2, x)", "x", &Rank{Op: "topk", K: 2, By: RankMean, Grouping: g("ns"), Wraps: []Wrap{{Op: WrapMul, C: -1, ScalarLeft: true}}}, ""},
		{"topk(1001, x)", "topk(1001, x)", nil, DeclineK},
		{"topk(scalar(y), x)", "topk(scalar(y), x)", nil, DeclineK},
		{"topk(2.5, x)", "topk(2.5, x)", nil, DeclineK},
		{"sum(topk(5, x))", "sum(topk(5, x))", nil, DeclineShape},
		{"topk(5, x) > 3", "topk(5, x) > 3", nil, DeclineShape},
		{"topk(5, x) or y", "topk(5, x) or y", nil, DeclineShape},
		{"(topk(5,x))", "x", &Rank{Op: "topk", K: 5, By: RankMean}, ""},
		{"topk(5,x) / 1e3", "x", &Rank{Op: "topk", K: 5, By: RankMean, Wraps: []Wrap{{Op: WrapDiv, C: 1000}}}, ""},
		{"+topk(5,x)", "x", &Rank{Op: "topk", K: 5, By: RankMean}, ""},
		{"topk without (pod) (5,x)", "x", &Rank{Op: "topk", K: 5, By: RankMean, Grouping: g("pod"), Without: true}, ""},
	}
	for _, c := range cases {
		t.Run(c.raw, func(t *testing.T) {
			p, err := Plan(Inputs{Query: c.raw, Kind: KindRange, StepMs: 15_000, Rate: true, Rank: RankMean}, MetricTypes{})
			if err != nil {
				t.Fatalf("Plan: %v", err)
			}
			if p.Query != c.sent || p.Expanded != c.raw || p.Bytes != len(c.sent) {
				t.Errorf("Query %q Expanded %q Bytes %d, want %q %q %d", p.Query, p.Expanded, p.Bytes, c.sent, c.raw, len(c.sent))
			}
			if !reflect.DeepEqual(p.Rank, c.rank) {
				t.Errorf("Rank %+v, want %+v", p.Rank, c.rank)
			}
			if p.Decline != c.decline {
				t.Errorf("Decline %q, want %q", p.Decline, c.decline)
			}
			w := p.Wire().Rank
			switch {
			case w == nil:
				t.Errorf("no wire rank")
			case c.rank != nil && (!w.Applied || w.Op != c.rank.Op || w.K != c.rank.K || w.By != "mean" || w.Grouped != (len(c.rank.Grouping) > 0)):
				t.Errorf("wire rank %+v", *w)
			case c.rank == nil && (w.Applied || w.Reason != string(c.decline) || w.By != "mean"):
				t.Errorf("wire rank %+v, want declined %s", *w, c.decline)
			}
		})
	}
	p, err := Plan(Inputs{Query: "1 - topk(5, a / b)", Kind: KindRange, StepMs: 15_000, Rate: true, Rank: RankMean}, MetricTypes{})
	if err != nil {
		t.Fatal(err)
	}
	if raw, ok := p.ToSource(0); !ok || raw != 12 {
		t.Errorf("ToSource(0) = %d, %v; want 12", raw, ok)
	}
	// Variables come first: topk($k, …) with k = 5.
	p, err = Plan(Inputs{Query: "topk($k, x)", Vars: map[string]vars.Value{"k": vars.Literal("5")}, Kind: KindRange, StepMs: 15_000,
		Rate: true, Rank: RankMax}, MetricTypes{})
	if err != nil {
		t.Fatal(err)
	}
	if p.Query != "x" || p.Rank == nil || p.Rank.K != 5 || p.Rank.By != RankMax {
		t.Errorf("topk($k, x): %q %+v", p.Query, p.Rank)
	}
}

// The raw text is sent when nothing ranks: an instant plan, no rank, no topk, an unparsable text.
func TestStableTopKNotApplied(t *testing.T) {
	for _, c := range []struct {
		name string
		in   Inputs
	}{
		{"instant", Inputs{Query: "topk(5,x)", Kind: KindInstant, StepMs: 15_000, Rate: true, Rank: RankMean}},
		{"no rank", Inputs{Query: "topk(5,x)", Kind: KindRange, StepMs: 15_000, Rate: true, Rank: RankNone}},
		{"no topk", Inputs{Query: "rate(x[5m])", Kind: KindRange, StepMs: 15_000, Rate: true, Rank: RankMean}},
		{"unparsable", Inputs{Query: "topk(5,", Kind: KindRange, StepMs: 15_000, Rate: true, Rank: RankMean}},
	} {
		p, err := Plan(c.in, MetricTypes{})
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if p.Query != c.in.Query || p.Rank != nil || p.Decline != "" || p.Wire().Rank != nil {
			t.Errorf("%s: %q %+v %q %+v", c.name, p.Query, p.Rank, p.Decline, p.Wire().Rank)
		}
	}
}

// sliceStream is a Stream over fixed series, then err (io.EOF when nil).
type sliceStream struct {
	ss   []*pulsusdb.Series
	i    int
	err  error
	comp pulsusdb.Completeness
}

func (s *sliceStream) Next() (*pulsusdb.Series, error) {
	if s.i < len(s.ss) {
		s.i++
		return s.ss[s.i-1], nil
	}
	if s.err != nil {
		return nil, s.err
	}
	return nil, io.EOF
}

func (s *sliceStream) Completeness() pulsusdb.Completeness { return s.comp }

// absent marks a point that is not present.
var absent = math.Float64frombits(0x7ff8dead00000001)

func isAbsent(v float64) bool { return math.Float64bits(v) == math.Float64bits(absent) }

// ser is a series of "name=value" labels and its points (absent: not present).
func ser(labels string, vs ...float64) *pulsusdb.Series {
	var ls []pulsusdb.Label
	for _, kv := range strings.Split(labels, ",") {
		n, v, _ := strings.Cut(kv, "=")
		ls = append(ls, pulsusdb.Label{Name: n, Value: v})
	}
	slices.SortFunc(ls, func(a, b pulsusdb.Label) int { return strings.Compare(a.Name, b.Name) })
	s := &pulsusdb.Series{Labels: ls, Key: keyhash.Labels(ls)}
	for i, v := range vs {
		s.Timestamps = append(s.Timestamps, int64(i)*15_000)
		if isAbsent(v) {
			s.Values, s.Present = append(s.Values, 0), append(s.Present, false)
		} else {
			s.Values, s.Present = append(s.Values, v), append(s.Present, true)
		}
	}
	return s
}

// fixtureAE is the plan's §5 grid: series a to e, label s, group g.
func fixtureAE() []*pulsusdb.Series {
	nan := math.NaN()
	return []*pulsusdb.Series{
		ser("g=x,s=a", 1, 2, 3, 4),
		ser("g=x,s=b", 10, 0, 0, 0),
		ser("g=y,s=c", 5, 5, 5, 5),
		ser("g=y,s=d", nan, absent, absent, absent),
		ser("g=y,s=e", 0, 0, 0, 9),
	}
}

func label(s *pulsusdb.Series, name string) string {
	for _, l := range s.Labels {
		if l.Name == name {
			return l.Value
		}
	}
	return ""
}

// selected runs SelectRanked over ss and returns the s labels of what it kept, in order.
func selected(t *testing.T, ss []*pulsusdb.Series, r Rank) []string {
	t.Helper()
	out, tooMany, _, err := SelectRanked(&sliceStream{ss: ss}, r)
	if err != nil || tooMany || out == nil {
		t.Fatalf("SelectRanked: %v, tooMany %v", err, tooMany)
	}
	var got []string
	for {
		s, err := out.Next()
		if errors.Is(err, io.EOF) {
			return got
		}
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, label(s, "s"))
	}
}

func near(a, b float64) bool {
	if math.IsNaN(a) || math.IsNaN(b) {
		return math.IsNaN(a) && math.IsNaN(b)
	}
	if a == b {
		return true
	}
	return math.Abs(a-b) <= 1e-9*math.Max(1, math.Abs(b))
}

// unit:stable-topk-select (SRF-079): the statistics, the selection and the order (plan #543 §3.2).
func TestSelectRanked(t *testing.T) {
	nan := math.NaN()
	want := map[string][4]float64{
		"a": {2.5, 4, 3.85, 4}, "b": {2.5, 10, 8.5, 0}, "c": {5, 5, 5, 5}, "d": {nan, nan, nan, nan}, "e": {2.25, 9, 7.65, 9},
	}
	for _, s := range fixtureAE() {
		w := want[label(s, "s")]
		for i, by := range []RankBy{RankMean, RankMax, RankP95, RankLast} {
			if got := statistic(s, by, false); !near(got, w[i]) {
				t.Errorf("%s %s = %v, want %v", label(s, "s"), by, got, w[i])
			}
		}
	}
	for _, c := range []struct {
		op   string
		k    int
		by   RankBy
		want []string
	}{
		{"topk", 2, RankMean, []string{"a", "c"}},
		{"topk", 2, RankMax, []string{"b", "e"}},
		{"topk", 2, RankP95, []string{"b", "e"}},
		{"topk", 2, RankLast, []string{"c", "e"}},
		{"bottomk", 2, RankMean, []string{"a", "e"}},
		{"topk", 4, RankMean, []string{"a", "b", "c", "e"}},
		{"bottomk", 4, RankMean, []string{"a", "b", "c", "e"}},
		{"topk", 9, RankMean, []string{"a", "b", "c", "d", "e"}},
	} {
		if got := selected(t, fixtureAE(), Rank{Op: c.op, K: c.k, By: c.by}); !slices.Equal(got, c.want) {
			t.Errorf("%s %d by %s = %v, want %v", c.op, c.k, c.by, got, c.want)
		}
	}
	// A mid-stream error is returned unchanged.
	boom := &pulsusdb.Error{Kind: pulsusdb.KindProtocol, Message: "cut"}
	if _, _, _, err := SelectRanked(&sliceStream{ss: fixtureAE()[:2], err: boom}, Rank{Op: "topk", K: 1, By: RankMean}); err != boom { //nolint:errorlint // the same value
		t.Errorf("mid-stream error %v, want %v", err, boom)
	}
	// A truncated read is too many: the caller falls back.
	_, tooMany, n, err := SelectRanked(&sliceStream{ss: fixtureAE(), comp: pulsusdb.Completeness{Truncated: true}}, Rank{Op: "topk", K: 1, By: RankMean})
	if err != nil || !tooMany || n != 5 {
		t.Errorf("truncated: tooMany %v, n %d, err %v; want true, 5", tooMany, n, err)
	}
}

// The mean never overflows, and an infinite or NaN mean orders as PromQL's avg_over_time.
func TestSelectRankedExtremes(t *testing.T) {
	big := []*pulsusdb.Series{ser("s=o1", 1e308, 1e308), ser("s=o2", 1.1e308, 1.1e308)}
	if m := statistic(big[0], RankMean, false); m != 1e308 {
		t.Errorf("mean o1 = %v", m)
	}
	if m := statistic(big[1], RankMean, false); !near(m, 1.1e308) || math.IsInf(m, 0) {
		t.Errorf("mean o2 = %v", m)
	}
	if got := selected(t, big, Rank{Op: "topk", K: 1, By: RankMean}); !slices.Equal(got, []string{"o2"}) {
		t.Errorf("topk 1 = %v, want o2", got)
	}
	inf := math.Inf(1)
	ss := func() []*pulsusdb.Series {
		return []*pulsusdb.Series{ser("s=p", 1, inf), ser("s=n", -inf, 1), ser("s=pn", inf, -inf), ser("s=f", 2, 2)}
	}
	for i, want := range []float64{inf, -inf, math.NaN(), 2} {
		if got := statistic(ss()[i], RankMean, false); !near(got, want) {
			t.Errorf("mean %s = %v, want %v", label(ss()[i], "s"), got, want)
		}
	}
	for _, c := range []struct {
		op   string
		k    int
		want []string
	}{
		{"topk", 1, []string{"p"}}, {"bottomk", 1, []string{"n"}},
		{"topk", 3, []string{"p", "n", "f"}}, {"bottomk", 3, []string{"p", "n", "f"}},
	} {
		if got := selected(t, ss(), Rank{Op: c.op, K: c.k, By: RankMean}); !slices.Equal(got, c.want) {
			t.Errorf("%s %d = %v, want %v", c.op, c.k, got, c.want)
		}
	}
}

// Groups: by, without (all labels but those and __name__).
func TestSelectRankedGroups(t *testing.T) {
	for _, r := range []Rank{
		{Op: "topk", K: 1, By: RankMean, Grouping: []string{"g"}},
		{Op: "topk", K: 1, By: RankMean, Grouping: []string{"s"}, Without: true},
	} {
		if got := selected(t, fixtureAE(), r); !slices.Equal(got, []string{"a", "c"}) {
			t.Errorf("%+v = %v, want a, c", r, got)
		}
	}
	named := []*pulsusdb.Series{ser("__name__=m1,g=x,s=m1", 1, 1, 1, 1), ser("__name__=m2,g=x,s=m2", 3, 3, 3, 3)}
	if got := selected(t, named, Rank{Op: "topk", K: 1, By: RankMean, Grouping: []string{"s"}, Without: true}); !slices.Equal(got, []string{"m2"}) {
		t.Errorf("names ignored: %v, want m2", got)
	}
}

// all reads every series of s.
func all(t *testing.T, s Stream) []*pulsusdb.Series {
	t.Helper()
	var out []*pulsusdb.Series
	for {
		x, err := s.Next()
		if errors.Is(err, io.EOF) {
			return out
		}
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, x)
	}
}

func sameBits(a, b float64) bool {
	if math.IsNaN(a) || math.IsNaN(b) {
		return math.IsNaN(a) && math.IsNaN(b)
	}
	return a == b && math.Signbit(a) == math.Signbit(b)
}

// The outer operations, at each present point (plan #543 §3.2a).
func TestApplyWraps(t *testing.T) {
	inf := math.Inf(1)
	m := func() []*pulsusdb.Series { return []*pulsusdb.Series{ser("__name__=m,s=a", 1, 2, 0, -4, absent)} }
	for _, c := range []struct {
		name string
		w    Wrap
		want [4]float64
	}{
		{"+1", Wrap{Op: WrapAdd, C: 1}, [4]float64{2, 3, 1, -3}},
		{"1 -", Wrap{Op: WrapSub, C: 1, ScalarLeft: true}, [4]float64{0, -1, 1, 5}},
		{"-1 *", Wrap{Op: WrapMul, C: -1, ScalarLeft: true}, [4]float64{-1, -2, math.Copysign(0, -1), 4}},
		{"* 2", Wrap{Op: WrapMul, C: 2}, [4]float64{2, 4, 0, -8}},
		{"/ 2", Wrap{Op: WrapDiv, C: 2}, [4]float64{0.5, 1, 0, -2}},
		{"2 /", Wrap{Op: WrapDiv, C: 2, ScalarLeft: true}, [4]float64{2, 1, inf, -0.5}},
		{"/ 0", Wrap{Op: WrapDiv, C: 0}, [4]float64{inf, inf, math.NaN(), -inf}},
		{"- 1", Wrap{Op: WrapSub, C: 1}, [4]float64{0, 1, -1, -5}},
		{"unary -", Wrap{Op: WrapNeg}, [4]float64{-1, -2, math.Copysign(0, -1), 4}},
	} {
		out, _, _, err := SelectRanked(&sliceStream{ss: m()}, Rank{Op: "topk", K: 1, By: RankMean, Wraps: []Wrap{c.w}})
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		got := all(t, out)
		if len(got) != 1 {
			t.Fatalf("%s: %d series", c.name, len(got))
		}
		s := got[0]
		if label(s, "__name__") != "" || label(s, "s") != "a" || s.Key != keyhash.Labels(s.Labels) {
			t.Errorf("%s: labels %v key %x", c.name, s.Labels, s.Key)
		}
		for i, w := range c.want {
			if !s.Present[i] || !sameBits(s.Values[i], w) {
				t.Errorf("%s: point %d = %v (present %v), want %v", c.name, i, s.Values[i], s.Present[i], w)
			}
		}
		if s.Present[4] {
			t.Errorf("%s: an absent point became present", c.name)
		}
	}
	out, _, _, err := SelectRanked(&sliceStream{ss: m()}, Rank{Op: "topk", K: 1, By: RankMean})
	if err != nil {
		t.Fatal(err)
	}
	if got := all(t, out); len(got) != 1 || label(got[0], "__name__") != "m" {
		t.Errorf("a bare topk drops the name: %+v", got)
	}
}

// sort and sort_desc order by the statistic; a name-dropping wrap that collides is PromQL's error,
// and disjoint series merge.
func TestApplyWrapsSortCollide(t *testing.T) {
	for _, c := range []struct {
		op   WrapOp
		want []string
	}{{WrapSortDesc, []string{"c", "a", "b"}}, {WrapSort, []string{"a", "b", "c"}}} {
		if got := selected(t, fixtureAE(), Rank{Op: "topk", K: 3, By: RankMean, Wraps: []Wrap{{Op: c.op}}}); !slices.Equal(got, c.want) {
			t.Errorf("sort %d = %v, want %v", c.op, got, c.want)
		}
	}
	named, _, _, err := SelectRanked(&sliceStream{ss: []*pulsusdb.Series{ser("__name__=m,s=a", 1)}}, Rank{Op: "topk", K: 1, By: RankMean, Wraps: []Wrap{{Op: WrapSort}}})
	if err != nil {
		t.Fatal(err)
	}
	if got := all(t, named); len(got) != 1 || label(got[0], "__name__") != "m" {
		t.Errorf("sort drops the name: %+v", got)
	}
	plus1 := Rank{Op: "topk", K: 2, By: RankMean, Wraps: []Wrap{{Op: WrapAdd, C: 1}}}
	_, _, _, err = SelectRanked(&sliceStream{ss: []*pulsusdb.Series{ser("__name__=m1,j=x", 1, 1), ser("__name__=m2,j=x", 5, 5)}}, plus1)
	var pe *pulsusdb.Error
	if !errors.As(err, &pe) || pe.Kind != pulsusdb.KindTooBroad || pe.Status != 422 || pe.Message != "vector cannot contain metrics with the same labelset" {
		t.Errorf("collision: %v, want TooBroad 422", err)
	}
	out, _, _, err := SelectRanked(&sliceStream{ss: []*pulsusdb.Series{ser("__name__=m1,j=x", 1, absent), ser("__name__=m2,j=x", absent, 5)}}, plus1)
	if err != nil {
		t.Fatalf("disjoint: %v", err)
	}
	got := all(t, out)
	if len(got) != 1 || label(got[0], "j") != "x" || len(got[0].Labels) != 1 || !got[0].Present[0] || !got[0].Present[1] ||
		got[0].Values[0] != 2 || got[0].Values[1] != 6 {
		t.Errorf("disjoint merge: %+v", got)
	}
}

// bench:stable-topk-select (plan #543 §5, T05 §7.1): 577 series of 1 008 points (7 d at 600 s), top
// 10 by p95; report only, ≤ 30 ms an operation on the reference host.
func BenchmarkStableTopKSelect(b *testing.B) {
	const series, points = 577, 1008
	base := make([]*pulsusdb.Series, series)
	ts := make([]int64, points)
	for i := range ts {
		ts[i] = int64(i) * 600_000
	}
	for i := range base {
		ls := []pulsusdb.Label{{Name: "pod", Value: "p" + strings.Repeat("x", i%7) + string(rune('a'+i%26))}, {Name: "i", Value: strings.Repeat("1", i%50)}}
		s := &pulsusdb.Series{Labels: ls, Key: keyhash.Labels(ls), Timestamps: ts, Values: make([]float64, points), Present: make([]bool, points)}
		for j := range points {
			s.Values[j], s.Present[j] = math.Sin(float64(i*j))*float64(i), j%13 != 0
		}
		base[i] = s
	}
	r := Rank{Op: "topk", K: 10, By: RankP95}
	b.ReportAllocs()
	for b.Loop() {
		if _, _, _, err := SelectRanked(&sliceStream{ss: base}, r); err != nil {
			b.Fatal(err)
		}
	}
}

// The selection gives the sorted quantile for every rank and length.
func TestQuantileSelection(t *testing.T) {
	for n := 1; n <= 40; n++ {
		for seed := range 5 {
			vs := make([]float64, n)
			for i := range vs {
				vs[i] = float64((i*7919 + seed*104729) % 13)
			}
			sorted := slices.Clone(vs)
			slices.Sort(sorted)
			for _, q := range []float64{0, 0.25, 0.5, 0.95, 1} {
				rank := q * float64(n-1)
				lo := math.Floor(rank)
				hi := math.Min(float64(n-1), lo+1)
				w := rank - lo
				want := sorted[int(lo)]*(1-w) + sorted[int(hi)]*w
				if got := quantile(q, slices.Clone(vs)); !near(got, want) {
					t.Fatalf("n %d seed %d q %v = %v, want %v", n, seed, q, got, want)
				}
			}
		}
	}
}

// unit:stable-topk-finite (#549): a reducing panel's rank reads finite samples only, as its
// reducer does; without the flag ±Inf ranks as §3.2 says.
func TestSelectRankedFinite(t *testing.T) {
	inf := math.Inf(1)
	ab := func() []*pulsusdb.Series {
		return []*pulsusdb.Series{ser("s=a", 1, inf), ser("s=b", 100, 100)}
	}
	for _, by := range []RankBy{RankLast, RankMean, RankMax} {
		if got := selected(t, ab(), Rank{Op: "topk", K: 1, By: by, Finite: true}); !slices.Equal(got, []string{"b"}) {
			t.Errorf("finite %s: kept %v, want [b]", by, got)
		}
		if got := selected(t, ab(), Rank{Op: "topk", K: 1, By: by}); !slices.Equal(got, []string{"a"}) {
			t.Errorf("%s: kept %v, want [a]", by, got)
		}
	}
	// No finite sample ranks as NaN: never kept before a number, top or bottom.
	cb := func() []*pulsusdb.Series {
		return []*pulsusdb.Series{ser("s=c", inf, math.Inf(-1)), ser("s=b", 100, 100)}
	}
	for _, by := range []RankBy{RankLast, RankMean, RankMax} {
		for _, op := range []string{"topk", "bottomk"} {
			if got := selected(t, cb(), Rank{Op: op, K: 1, By: by, Finite: true}); !slices.Equal(got, []string{"b"}) {
				t.Errorf("finite %s %s: kept %v, want [b]", op, by, got)
			}
		}
		if got := statistic(ser("s=c", inf, math.Inf(-1)), by, true); !math.IsNaN(got) {
			t.Errorf("finite %s of no finite sample = %v, want NaN", by, got)
		}
	}
	// The finite mean skips the infinities: (1 + 3) / 2.
	if got := statistic(ser("s=d", 1, inf, 3, math.NaN()), RankMean, true); got != 2 {
		t.Errorf("finite mean = %v, want 2", got)
	}
}

// unit:stable-topk-finite (#549): large values that cancel keep the small ones in the compensated
// mean, as the client's mean reducer (vis/mean.ts) computes it: A ≈ 0.333 is kept before B 0.1.
func TestSelectRankedCancel(t *testing.T) {
	ss := []*pulsusdb.Series{ser("s=a", 1e16, 1, -1e16), ser("s=b", 0.1, 0.1, 0.1)}
	if got := statistic(ss[0], RankMean, true); !near(got, 1.0/3) {
		t.Errorf("finite mean of a = %v, want 1/3", got)
	}
	if got := selected(t, ss, Rank{Op: "topk", K: 1, By: RankMean, Finite: true}); !slices.Equal(got, []string{"a"}) {
		t.Errorf("kept %v, want [a]", got)
	}
}
