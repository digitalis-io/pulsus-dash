package prom

import (
	"container/heap"
	"errors"
	"io"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/prometheus/prometheus/promql/parser"

	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// RankBy is the statistic a stable top-k ranks by (SRF-079, T07-032, ADR-0070); RankNone ranks
// per step (PromQL's own, today's behaviour).
type RankBy string

// The statistics.
const (
	RankNone RankBy = ""
	RankMean RankBy = "mean"
	RankMax  RankBy = "max"
	RankP95  RankBy = "p95"
	RankLast RankBy = "last"
)

// ValidRank reports whether r is RankNone or one of the statistics.
func ValidRank(r RankBy) bool {
	switch r {
	case RankNone, RankMean, RankMax, RankP95, RankLast:
		return true
	}
	return false
}

// MaxStableK is the largest k a stable top-k selects; a larger k runs per step (DeclineK).
const MaxStableK = 1000

// WrapOp is one outer operation of a ranked query, applied locally to the kept set (§3.2a).
type WrapOp uint8

// The outer operations.
const (
	WrapAdd WrapOp = iota
	WrapSub
	WrapMul
	WrapDiv
	WrapNeg
	WrapSort
	WrapSortDesc
)

// Wrap is one outer operation: C is the number literal of Add to Div; ScalarLeft means c op v.
type Wrap struct {
	Op         WrapOp
	C          float64
	ScalarLeft bool
}

// Rank is an applied stable top-k: topk or bottomk, its k and statistic, its by or without
// labels, and the outer operations, innermost first.
type Rank struct {
	Op       string // "topk" | "bottomk"
	K        int
	By       RankBy
	Grouping []string
	Without  bool
	Wraps    []Wrap
	// Finite ranks on finite samples only (#549): last, mean and max skip NaN and ±Inf, as a
	// reducing panel's reducer does; a series with none ranks as NaN. False: §3.2's statistics.
	Finite bool
}

// RankDecline is why a ranked request runs per step.
type RankDecline string

// The declines: k is not an integer literal from 1 to MaxStableK; the top-k is not on the spine;
// the read of the inner expression was cut (the caller falls back).
const (
	DeclineK       RankDecline = "k"
	DeclineShape   RankDecline = "shape"
	DeclineTooMany RankDecline = "too_many"
)

// RankWire is the wire form of a plan's rank (OpenAPI PlannedRank).
type RankWire struct {
	Applied bool   `json:"applied"`
	Op      string `json:"op,omitempty"`
	K       int    `json:"k,omitempty"`
	Grouped bool   `json:"grouped,omitempty"`
	By      string `json:"by"`
	Reason  string `json:"reason,omitempty"`
	Series  int    `json:"series,omitempty"` // too_many: the series read before the cap
}

// rankWire is the plan's wire rank: nil unless the request ranked and the text has a top-k.
func (p Planned) rankWire() *RankWire {
	if p.rankBy == RankNone || !p.ranked {
		return nil
	}
	if r := p.Rank; r != nil {
		return &RankWire{Applied: true, Op: r.Op, K: r.K, Grouped: r.Without || len(r.Grouping) > 0, By: string(r.By)}
	}
	return &RankWire{By: string(p.rankBy), Reason: string(p.Decline), Series: p.DeclineSeries}
}

// Declined is p as a ranked request (statistic by) that ran per step for d; n is the series read
// before the cap (DeclineTooMany), else 0. The route marks its fallback plan with it (§4.1).
func (p Planned) Declined(by RankBy, d RankDecline, n int) Planned {
	p.rankBy, p.ranked, p.Rank, p.Decline, p.DeclineSeries = by, true, nil, d, n
	return p
}

// spine is the result of reading a text's stable top-k (§3.1).
type spine struct {
	rank     *Rank       // accepted: the top-k, without its statistic
	decline  RankDecline // declined
	has      bool        // the text has a topk or bottomk anywhere
	from, to int         // accepted: the byte span of the top-k's inner expression
}

// hasTopK reports whether expr holds a topk or bottomk anywhere.
func hasTopK(expr parser.Node) bool {
	found := false
	parser.Inspect(expr, func(n parser.Node, _ []parser.Node) error {
		if a, ok := n.(*parser.AggregateExpr); ok && (a.Op == parser.TOPK || a.Op == parser.BOTTOMK) {
			found = true
		}
		return nil
	})
	return found
}

// numberOf is e's value when e is a number literal, parentheses allowed.
func numberOf(e parser.Expr) (float64, bool) {
	n, ok := unparen(e).(*parser.NumberLiteral)
	if !ok {
		return 0, false
	}
	return n.Val, true
}

// arithmetic is the wrap of a + - * / operator.
var arithmetic = map[parser.ItemType]WrapOp{parser.ADD: WrapAdd, parser.SUB: WrapSub, parser.MUL: WrapMul, parser.DIV: WrapDiv}

// readSpine descends text's parsed tree from its root while the nodes are the spine of §3.1:
// parentheses, sort and sort_desc, unary minus (plus is a no-op), and + - * / with a number
// literal on one side; it stops at a topk or bottomk. It never fails: a parse error or a panic of
// the parser is a text without a top-k.
func readSpine(text string) (sp spine) {
	defer func() {
		if recover() != nil {
			sp = spine{}
		}
	}()
	expr, err := promParser.ParseExpr(text)
	if err != nil || expr == nil || !hasTopK(expr) {
		return spine{}
	}
	sp.has = true
	var wraps []Wrap // outermost first
	e := expr
	for {
		switch n := e.(type) {
		case *parser.ParenExpr:
			e = n.Expr
			continue
		case *parser.Call:
			if n.Func != nil && len(n.Args) == 1 && (n.Func.Name == "sort" || n.Func.Name == "sort_desc") {
				op := WrapSort
				if n.Func.Name == "sort_desc" {
					op = WrapSortDesc
				}
				wraps, e = append(wraps, Wrap{Op: op}), n.Args[0]
				continue
			}
		case *parser.UnaryExpr:
			switch n.Op {
			case parser.SUB:
				wraps, e = append(wraps, Wrap{Op: WrapNeg}), n.Expr
				continue
			case parser.ADD:
				e = n.Expr
				continue
			}
		case *parser.BinaryExpr:
			op, ok := arithmetic[n.Op]
			if !ok {
				break
			}
			if c, ok := numberOf(n.LHS); ok {
				wraps, e = append(wraps, Wrap{Op: op, C: c, ScalarLeft: true}), n.RHS
				continue
			}
			if c, ok := numberOf(n.RHS); ok {
				wraps, e = append(wraps, Wrap{Op: op, C: c}), n.LHS
				continue
			}
		case *parser.AggregateExpr:
			if n.Op != parser.TOPK && n.Op != parser.BOTTOMK {
				break
			}
			k, ok := numberOf(n.Param)
			if !ok || k != math.Trunc(k) || k < 1 || k > MaxStableK {
				sp.decline = DeclineK
				return sp
			}
			slices.Reverse(wraps)
			r := &Rank{Op: "topk", K: int(k), Without: n.Without, Wraps: wraps}
			if n.Op == parser.BOTTOMK {
				r.Op = "bottomk"
			}
			if len(n.Grouping) > 0 {
				r.Grouping = slices.Clone(n.Grouping)
			}
			pr := n.Expr.PositionRange()
			sp.rank, sp.from, sp.to = r, int(pr.Start), int(pr.End)
			return sp
		}
		sp.decline = DeclineShape
		return sp
	}
}

// applyRank is the stable top-k rewrite of a range plan (§3.1, after the rate switch): with a
// statistic and a top-k on the spine the sent text is the top-k's inner expression, one segment of
// the filtered text; otherwise the plan says why it runs per step.
func applyRank(out *Planned, filtered string, by RankBy) {
	out.rankBy = by
	if out.RateApplied {
		// A rate rewrite is of a bare selector: no top-k.
		return
	}
	sp := readSpine(filtered)
	out.ranked = sp.has
	if sp.rank == nil {
		out.Decline = sp.decline
		return
	}
	sp.rank.By = by
	sent := filtered[sp.from:sp.to]
	out.Query, out.Rank = sent, sp.rank
	out.rw = []segment{{sentFrom: 0, sentLen: len(sent), rawFrom: sp.from, rawLen: len(sent), kind: segCopy}}
}

// Stream is a source of range series: a pulsusdb.ResultStream, or SelectRanked's result.
type Stream interface {
	Next() (*pulsusdb.Series, error)
	Completeness() pulsusdb.Completeness
}

// seriesStream is a Stream over series held in memory, with a fixed completeness.
type seriesStream struct {
	ss   []*pulsusdb.Series
	i    int
	comp pulsusdb.Completeness
	// rest: the last of ss is what those left out add up to.
	rest bool
}

func (s *seriesStream) Next() (*pulsusdb.Series, error) {
	if s.i >= len(s.ss) {
		return nil, io.EOF
	}
	s.i++
	return s.ss[s.i-1], nil
}

func (s *seriesStream) Completeness() pulsusdb.Completeness { return s.comp }

// Held is how many series a selection kept, what the others add up to not counted; 0 for a stream that is read from elsewhere.
func Held(s Stream) int {
	h, ok := s.(*seriesStream)
	switch {
	case !ok:
		return 0
	case h.rest:
		return len(h.ss) - 1
	}
	return len(h.ss)
}

// HasRest reports whether the last series of a selection is what those left out add up to.
func HasRest(s Stream) bool {
	h, ok := s.(*seriesStream)
	return ok && h.rest
}

// candidate is one series read, with its statistic and its place upstream.
type candidate struct {
	s    *pulsusdb.Series
	stat float64
	pos  int
}

// compareLabels orders two sorted label sets: by name, then value, pair by pair; a prefix first.
func compareLabels(a, b []pulsusdb.Label) int {
	for i := range min(len(a), len(b)) {
		if c := strings.Compare(a[i].Name, b[i].Name); c != 0 {
			return c
		}
		if c := strings.Compare(a[i].Value, b[i].Value); c != 0 {
			return c
		}
	}
	return len(a) - len(b)
}

// before reports whether a is kept before b: the larger statistic for topk, the smaller for
// bottomk, a NaN never before a number, and on a tie the label set sorting first.
func before(a, b candidate, top bool) bool {
	an, bn := math.IsNaN(a.stat), math.IsNaN(b.stat)
	switch {
	case an != bn:
		return bn
	case !an && a.stat != b.stat:
		if top {
			return a.stat > b.stat
		}
		return a.stat < b.stat
	}
	return compareLabels(a.s.Labels, b.s.Labels) < 0
}

// group is the k best of one group: a heap whose root is the one kept last (the first to go).
type group struct {
	c   []candidate
	top bool
}

func (g *group) Len() int           { return len(g.c) }
func (g *group) Less(i, j int) bool { return before(g.c[j], g.c[i], g.top) }
func (g *group) Swap(i, j int)      { g.c[i], g.c[j] = g.c[j], g.c[i] }
func (g *group) Push(x any)         { g.c = append(g.c, x.(candidate)) } //nolint:forcetypeassert // heap.Interface: only candidates are pushed
func (g *group) Pop() any {
	x := g.c[len(g.c)-1]
	g.c = g.c[:len(g.c)-1]
	return x
}

// offer keeps c when the group holds fewer than k or c is kept before the root; left is what isn't kept for it, nil for none.
func (g *group) offer(c candidate, k int) (left *pulsusdb.Series) {
	if len(g.c) < k {
		heap.Push(g, c)
		return nil
	}
	if before(c, g.c[0], g.top) {
		left, g.c[0] = g.c[0].s, c
		heap.Fix(g, 0)
		return left
	}
	return c.s
}

// groupKey is the group of ls: the by labels' values, or every label but the without labels and
// __name__ (PromQL).
func groupKey(ls []pulsusdb.Label, r Rank) string {
	var b strings.Builder
	if r.Without {
		for _, l := range ls {
			if l.Name == "__name__" || slices.Contains(r.Grouping, l.Name) {
				continue
			}
			b.WriteString(l.Name)
			b.WriteByte(0xff)
			b.WriteString(l.Value)
			b.WriteByte(0xff)
		}
		return b.String()
	}
	for _, name := range r.Grouping {
		for _, l := range ls {
			if l.Name == name {
				b.WriteString(l.Value)
				break
			}
		}
		b.WriteByte(0xff)
	}
	return b.String()
}

// SelectRanked reads s to io.EOF (an error is returned unchanged), keeps the k best series of each
// group by r's statistic (§3.2), in upstream order, and applies r's outer operations (§3.2a), whose
// collision is PromQL's KindTooBroad error. tooMany, with n the series read, when s's completeness
// is truncated: a cut read is never ranked, the caller falls back (§4.1). It holds at most k series
// per group.
func SelectRanked(s Stream, r Rank) (out Stream, tooMany bool, n int, err error) {
	out, tooMany, n, _, err = SelectRankedMost(s, r, 0, false)
	return out, tooMany, n, err
}

// SelectRankedMost is SelectRanked with at most most of the kept series, 0 for all: the best by r's own order, so of a
// bottomk the lowest. kept is how many there were.
// With sum the last series of out is what those left out by most add up to, once any are.
func SelectRankedMost(s Stream, r Rank, most int, sum bool) (out Stream, tooMany bool, n, kept int, err error) {
	top := r.Op != "bottomk"
	groups := map[string]*group{}
	var order []string
	var scratch []float64
	for {
		ser, err := s.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, false, n, 0, err
		}
		var stat float64
		stat, scratch = statisticInto(ser, r.By, r.Finite, scratch)
		key := groupKey(ser.Labels, r)
		g := groups[key]
		if g == nil {
			g = &group{top: top}
			groups[key] = g
			order = append(order, key)
		}
		g.offer(candidate{s: ser, stat: stat, pos: n}, r.K)
		n++
	}
	comp := s.Completeness()
	if comp.Truncated {
		return nil, true, n, 0, nil
	}
	var all []candidate
	for _, key := range order {
		all = append(all, groups[key].c...)
	}
	kept = len(all)
	var left steps
	if most > 0 && kept > most {
		sort.Slice(all, func(i, j int) bool { return before(all[i], all[j], top) })
		if sum {
			ls, err := applyWraps(inOrder(all[most:]), r.Wraps, r.By, r.Finite)
			if err != nil {
				return nil, false, n, kept, err
			}
			for _, x := range ls {
				left.add(x)
			}
		}
		all = all[:most]
	}
	ss, err := applyWraps(inOrder(all), r.Wraps, r.By, r.Finite)
	if err != nil {
		return nil, false, n, kept, err
	}
	if x := left.total(); x != nil {
		ss = append(ss, x)
	}
	return &seriesStream{ss: ss, comp: comp, rest: left.ts != nil}, false, n, kept, nil
}

// MaxTop is the most series a Top keeps, and the most keys it is given.
const MaxTop = 1000

// MaxAtEach is the most series of a top that was chosen for each moment: of all moments together there may be many more than
// of one.
const MaxAtEach = 500

// Top cuts whatever a text answers to its highest series over the range (T07-043). The text stays as
// it is written: unlike a Rank, which reads a topk of the text, it is of the request alone.
type Top struct {
	K  int
	By RankBy
	// Keep, when not nil, are the keys of the series to keep instead: the ones of another range.
	Keep map[uint64]struct{}
	// Buckets gives a histogram whole, as it is drawn as one picture: an answer that has nothing but buckets.
	Buckets bool
	// Rest: what else is given of the series that are left out.
	Rest Rest
	// Many is set when it is known that the source doesn't give all series.
	Many *Many
}

// Many is what is known of a source that doesn't give all series: how many it gave, the moment its
// choice is of (0: none yet), or that it only chooses for each moment.
type Many struct {
	Series     int
	AsOf       int64
	EachMoment bool
}

// TopWire is the wire form of a cut (OpenAPI PlannedTop): Series were there. Partial: there are more,
// since the source doesn't give all; it chose the highest itself, over the range before AsOf, or
// without AsOf those of each moment. Chosen: a top for each moment took so many series in all, and these K were in it the
// most often.
type TopWire struct {
	K       int    `json:"k"`
	By      string `json:"by"`
	Series  int    `json:"series"`
	Partial bool   `json:"partial,omitempty"`
	AsOf    int64  `json:"as_of,omitempty"`
	Chosen  int    `json:"chosen,omitempty"`
	// Rest says what the answer has beside or in place of the K: RestSum, one more series, the last, that the others add up to;
	// RestRange, the three of SelectRange alone.
	Rest string `json:"rest,omitempty"`
}

// SelectTop reads s to its end and keeps t's series, in upstream order, with s's completeness; n is
// the series with a value in the range. A moment without a number (0/0) doesn't count for any of the statistics, an
// infinity does. It holds at most K of them, or those of Keep, and with Buckets a whole histogram.
func SelectTop(s Stream, t Top) (out Stream, n int, err error) {
	var scratch []float64
	return selectBest(s, t, t.K, func(ser *pulsusdb.Series) float64 {
		var v float64
		if t.By == RankMean {
			return mean(ser, skipNaN)
		}
		v, scratch = statisticInto(ser, t.By, false, scratch)
		return v
	})
}

// SelectAtEach is SelectTop of what was chosen for each moment already: an average over moments at which a series wasn't
// there means nothing, and a cut by it would leave moments without any. All of them are kept, or the MaxAtEach that were
// there the most often.
func SelectAtEach(s Stream, t Top) (out Stream, n int, err error) {
	t.Buckets = false
	return selectBest(s, t, MaxAtEach, func(ser *pulsusdb.Series) float64 {
		n := 0
		for _, there := range ser.Present {
			if there {
				n++
			}
		}
		return float64(n)
	})
}

// each gives f the series of s that have a sample in the range, to the end of s; n is how many.
func each(s Stream, f func(*pulsusdb.Series)) (n int, err error) {
	for {
		ser, err := s.Next()
		if errors.Is(err, io.EOF) {
			return n, nil
		}
		if err != nil {
			return n, err
		}
		if !slices.Contains(ser.Present, true) {
			continue // nothing of it is in the range
		}
		n++
		f(ser)
	}
}

func selectBest(s Stream, t Top, k int, of func(*pulsusdb.Series) float64) (out Stream, n int, err error) {
	g := &group{top: true}
	var left steps
	offer := func(c candidate) {
		if x := g.offer(c, k); x != nil && t.Rest == RestSum {
			left.add(x)
		}
	}
	// Every series so far, while they are the buckets of a histogram.
	var buckets []candidate
	whole, finite := t.Buckets && t.Keep == nil, false
	at := 0
	n, err = each(s, func(ser *pulsusdb.Series) {
		c := candidate{s: ser, pos: at}
		at++
		if t.Keep != nil {
			if _, ok := t.Keep[ser.Key]; ok {
				g.c = append(g.c, c)
			}
			return
		}
		c.stat = of(ser)
		if whole {
			le, ok := bound(ser)
			if ok {
				finite = finite || !math.IsInf(le, 0)
				buckets = append(buckets, c)
				return
			}
			whole = false
			for _, b := range buckets {
				offer(b)
			}
			buckets = nil
		}
		offer(c)
	})
	if err != nil {
		return nil, n, err
	}
	comp := s.Completeness()
	if whole && finite && !comp.Truncated {
		return &seriesStream{ss: inOrder(buckets), comp: comp}, n, nil
	}
	for _, b := range buckets {
		offer(b)
	}
	kept := &seriesStream{ss: inOrder(g.c), comp: comp}
	// Of a part of all series it would be a part of the sum.
	if x := left.total(); x != nil && !comp.Truncated {
		kept.ss, kept.rest = append(kept.ss, x), true
	}
	return kept, n, nil
}

// bound is the upper bound of a bucket; false when the series is none.
func bound(s *pulsusdb.Series) (float64, bool) {
	for _, l := range s.Labels {
		if l.Name == "le" {
			v, err := strconv.ParseFloat(l.Value, 64)
			return v, err == nil && !math.IsNaN(v) && !math.IsInf(v, -1)
		}
	}
	return 0, false
}

// inOrder is the series of cs as they came.
func inOrder(cs []candidate) []*pulsusdb.Series {
	sort.Slice(cs, func(i, j int) bool { return cs[i].pos < cs[j].pos })
	ss := make([]*pulsusdb.Series, len(cs))
	for i, c := range cs {
		ss[i] = c.s
	}
	return ss
}

// HasTop reports whether the text has a topk or bottomk anywhere.
func (p Planned) HasTop() bool { return readSpine(p.Query).has }

// AtEach reports whether the text is a top that the source chooses for each moment: one that isn't ranked over the range.
func (p Planned) AtEach() bool {
	if p.Rank != nil {
		return false
	}
	sp := readSpine(p.Query)
	return sp.rank != nil || sp.decline == DeclineK
}

// TopAtEach is p with the source choosing the k highest of each moment; false when that text would
// be too long to send.
func (p Planned) TopAtEach(k int) (Planned, bool) {
	return p.around("topk("+strconv.Itoa(k)+", ", "\n)") // after a comment too
}

// overTime is the function that works out a statistic over a range.
var overTime = map[RankBy]string{RankMean: "avg_over_time(", RankMax: "max_over_time(", RankLast: "last_over_time(", RankP95: "quantile_over_time(0.95, "}

// TopAsOf is p with the source choosing t's highest over the rangeMs before asOf: the same series at
// each step, and for as long as asOf is the same. A moment without a number doesn't count, as in SelectTop: a comparison
// leaves it out. false when that text would be too long to send.
func (p Planned) TopAsOf(t Top, asOf, rangeMs, stepMs int64) (Planned, bool) {
	at := strconv.FormatFloat(float64(asOf)/1000, 'f', 3, 64)
	return p.around("(", "\n) and topk("+strconv.Itoa(t.K)+", "+overTime[t.By]+"(("+p.Query+
		"\n) <= +Inf)["+FormatDuration(max(rangeMs, stepMs))+":"+FormatDuration(stepMs)+"] @ "+at+"))")
}

// around is p with more text round it, which positions of errors aren't about.
func (p Planned) around(prefix, suffix string) (Planned, bool) {
	n := len(p.Query)
	if len(prefix)+n+len(suffix) > MaxSentBytes {
		return p, false
	}
	rw := []segment{{sentFrom: 0, sentLen: len(prefix), kind: segAdded}}
	for _, s := range p.rw {
		s.sentFrom += len(prefix)
		rw = append(rw, s)
	}
	p.rw = append(rw, segment{sentFrom: len(prefix) + n, sentLen: len(suffix), kind: segAdded})
	p.Query = prefix + p.Query + suffix
	p.Bytes = len(p.Query)
	return p, true
}

// statistic is s's statistic by (§3.2): NaN for no value; finite skips NaN and ±Inf (#549).
func statistic(s *pulsusdb.Series, by RankBy, finite bool) float64 {
	v, _ := statisticInto(s, by, finite, nil)
	return v
}

// counted reports whether v is a sample a statistic reads: never NaN, and never ±Inf when finite.
func counted(v float64, finite bool) bool {
	return !math.IsNaN(v) && (!finite || !math.IsInf(v, 0))
}

// statisticInto is statistic with a scratch buffer for p95, returned for reuse.
func statisticInto(s *pulsusdb.Series, by RankBy, finite bool, scratch []float64) (float64, []float64) {
	switch by {
	case RankMax:
		m, seen := math.Inf(-1), false
		for i, v := range s.Values {
			if s.Present[i] && counted(v, finite) && (!seen || v > m) {
				m, seen = v, true
			}
		}
		if !seen {
			return math.NaN(), scratch
		}
		return m, scratch
	case RankLast:
		for i := len(s.Values) - 1; i >= 0; i-- {
			if s.Present[i] && counted(s.Values[i], finite) {
				return s.Values[i], scratch
			}
		}
		return math.NaN(), scratch
	case RankP95:
		scratch = scratch[:0]
		for i, v := range s.Values {
			if s.Present[i] && counted(v, finite) {
				scratch = append(scratch, v)
			}
		}
		return quantile(0.95, scratch), scratch
	default:
		if finite {
			return mean(s, finiteOnly), scratch
		}
		return mean(s, everyValue), scratch
	}
}

// quantile is PromQL's quantile_over_time of vs (reordered here): linear between the ⌊h⌋-th and the
// next smallest, h = q·(n−1); NaN for none. A selection, not a sort: O(n) on average.
func quantile(q float64, vs []float64) float64 {
	n := len(vs)
	if n == 0 {
		return math.NaN()
	}
	rank := q * float64(n-1)
	lower := int(math.Max(0, math.Floor(rank)))
	w := rank - math.Floor(rank)
	lo := nthSmallest(vs, lower)
	if lower+1 >= n || w == 0 {
		return lo
	}
	// After the selection every value past lower is at least lo: the next smallest is their least.
	hi := vs[lower+1]
	for _, v := range vs[lower+2:] {
		hi = min(hi, v)
	}
	return lo*(1-w) + hi*w
}

// nthSmallest reorders vs (no NaN) so vs[k] is its k-th smallest, everything before it no larger
// and everything after no smaller (Hoare's selection, median-of-three pivots), and returns it.
func nthSmallest(vs []float64, k int) float64 {
	lo, hi := 0, len(vs)-1
	for lo < hi {
		mid := lo + (hi-lo)/2
		if vs[mid] < vs[lo] {
			vs[mid], vs[lo] = vs[lo], vs[mid]
		}
		if vs[hi] < vs[lo] {
			vs[hi], vs[lo] = vs[lo], vs[hi]
		}
		if vs[hi] < vs[mid] {
			vs[hi], vs[mid] = vs[mid], vs[hi]
		}
		pivot := vs[mid]
		i, j := lo, hi
		for i <= j {
			for vs[i] < pivot {
				i++
			}
			for vs[j] > pivot {
				j--
			}
			if i <= j {
				vs[i], vs[j] = vs[j], vs[i]
				i++
				j--
			}
		}
		switch {
		case k <= j:
			hi = j
		case k >= i:
			lo = i
		default:
			return vs[k]
		}
	}
	return vs[k]
}

// kahanSumInc adds inc to sum with c's compensation (PromQL's).
func kahanSumInc(inc, sum, c float64) (float64, float64) {
	t := sum + inc
	switch {
	case math.IsInf(t, 0):
		c = 0
	case math.Abs(sum) >= math.Abs(inc):
		c += (sum - t) + inc
	default:
		c += (inc - t) + sum
	}
	return t, c
}

// meanOf is the values that a mean is of.
type meanOf uint8

const (
	everyValue meanOf = iota // as avg_over_time has it
	skipNaN                  // all but NaN (T07-043)
	finiteOnly               // #549
)

// mean is avg_over_time of s's present values: a NaN, or +Inf with −Inf, is NaN; else an infinity
// wins; else a Kahan-compensated sum ÷ n that turns to the incremental mean before it would
// overflow. NaN for no value. counts says which values are read.
func mean(s *pulsusdb.Series, counts meanOf) float64 {
	var posInf, negInf bool
	count := 0
	for i, v := range s.Values {
		if !s.Present[i] || counts != everyValue && !counted(v, counts == finiteOnly) {
			continue
		}
		count++
		switch {
		case math.IsNaN(v):
			return math.NaN()
		case math.IsInf(v, 1):
			posInf = true
		case math.IsInf(v, -1):
			negInf = true
		}
	}
	switch {
	case count == 0, posInf && negInf:
		return math.NaN()
	case posInf:
		return math.Inf(1)
	case negInf:
		return math.Inf(-1)
	}
	var sum, c, avg, avgC float64
	incremental := false
	n := 0.0
	for i, v := range s.Values {
		if !s.Present[i] || counts != everyValue && !counted(v, counts == finiteOnly) {
			continue
		}
		n++
		if !incremental {
			ns, nc := kahanSumInc(v, sum, c)
			if !math.IsInf(ns, 0) {
				sum, c = ns, nc
				continue
			}
			incremental = true
			avg, avgC = sum/(n-1), c/(n-1)
		}
		q := (n - 1) / n
		avg, avgC = kahanSumInc(v/n, q*avg, q*avgC)
	}
	if incremental {
		return avg + avgC
	}
	return sum/n + c/n
}

// withoutName is ls without __name__ (a new slice when it had one).
func withoutName(ls []pulsusdb.Label) []pulsusdb.Label {
	i := slices.IndexFunc(ls, func(l pulsusdb.Label) bool { return l.Name == "__name__" })
	if i < 0 {
		return ls
	}
	return slices.Delete(slices.Clone(ls), i, i+1)
}

// errSameLabelset is PromQL's error for two series of one label set at one step.
func errSameLabelset() error {
	return &pulsusdb.Error{Kind: pulsusdb.KindTooBroad, Status: 422, Message: "vector cannot contain metrics with the same labelset"}
}

// arith is v op c, or c op v, in float64 (x/0 = ±Inf, 0/0 = NaN, as PromQL).
func arith(op WrapOp, v, c float64, left bool) float64 {
	a, b := v, c
	if left {
		a, b = c, v
	}
	switch op {
	case WrapAdd:
		return a + b
	case WrapSub:
		return a - b
	case WrapMul:
		return a * b
	case WrapDiv:
		return a / b
	}
	return v
}

// applyWraps applies the outer operations, innermost first, at each present point (§3.2a): an
// arithmetic or a negation drops __name__ and recomputes the key, two series then sharing a label
// set merge unless both are present at one point (errSameLabelset); sort and sort_desc reorder by
// the statistic of the current values, NaN last.
func applyWraps(ss []*pulsusdb.Series, wraps []Wrap, by RankBy, finite bool) ([]*pulsusdb.Series, error) {
	for _, w := range wraps {
		switch w.Op {
		case WrapSort, WrapSortDesc:
			sortSeries(ss, w.Op == WrapSortDesc, by, finite)
			continue
		}
		for _, s := range ss {
			for i, v := range s.Values {
				if !s.Present[i] {
					continue
				}
				if w.Op == WrapNeg {
					s.Values[i] = -v
				} else {
					s.Values[i] = arith(w.Op, v, w.C, w.ScalarLeft)
				}
			}
			if ls := withoutName(s.Labels); len(ls) != len(s.Labels) {
				s.Labels, s.Key = ls, keyhash.Labels(ls)
			}
		}
		var err error
		if ss, err = merge(ss); err != nil {
			return nil, err
		}
	}
	return ss, nil
}

// merge folds the series of one label set into the first of them; two present at one point is
// errSameLabelset.
func merge(ss []*pulsusdb.Series) ([]*pulsusdb.Series, error) {
	out := ss[:0]
	at := map[uint64][]int{}
	for _, s := range ss {
		j := -1
		for _, k := range at[s.Key] {
			if compareLabels(out[k].Labels, s.Labels) == 0 {
				j = k
				break
			}
		}
		if j < 0 {
			at[s.Key] = append(at[s.Key], len(out))
			out = append(out, s)
			continue
		}
		into := out[j]
		for i := range s.Values {
			if !s.Present[i] {
				continue
			}
			if into.Present[i] {
				return nil, errSameLabelset()
			}
			into.Values[i], into.Present[i] = s.Values[i], true
		}
	}
	return out, nil
}

// sortSeries orders ss by their statistic, ascending or descending, NaN last, ties by label set.
func sortSeries(ss []*pulsusdb.Series, desc bool, by RankBy, finite bool) {
	stats := make(map[*pulsusdb.Series]float64, len(ss))
	for _, s := range ss {
		stats[s] = statistic(s, by, finite)
	}
	sort.SliceStable(ss, func(i, j int) bool {
		a, b := stats[ss[i]], stats[ss[j]]
		an, bn := math.IsNaN(a), math.IsNaN(b)
		switch {
		case an != bn:
			return bn
		case !an && a != b:
			if desc {
				return a > b
			}
			return a < b
		}
		return compareLabels(ss[i].Labels, ss[j].Labels) < 0
	})
}
