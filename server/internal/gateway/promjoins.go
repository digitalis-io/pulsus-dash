package gateway

import (
	"cmp"
	"context"
	"encoding/binary"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// POST prom/joins (T07-037): which labels pair the series of two metrics, worked out from their tables. Without a second metric
// it is tried with all whose name ends in _info, by the convention of the language that such a metric is there to lend labels.

const (
	maxJoins    = 50
	infoSuffix  = "_info"
	infoSeries  = 1000 // of a metric that may lend, at most
	infoMetrics = 200
	infoTotal   = 20_000 // series of them all
	infoAge     = 10 * time.Minute

	// A label may be left out only below this share of the series on the left (mayDrop has the other conditions).
	dropReachPercent = 10
)

type promJoinWith struct {
	Metric   *string            `json:"metric"`
	Matchers []promplan.Matcher `json:"matchers"`
}

type promJoinsRequest struct {
	promSelect
	Metric *string       `json:"metric"`
	With   *promJoinWith `json:"with"`
	On     *[]string     `json:"on"`
	Limit  *int          `json:"limit"`
}

func (p *promReads) serveJoins(w http.ResponseWriter, r *http.Request) {
	var req promJoinsRequest
	limit := 0
	right, _ := promplan.ReadMatchers(nil, nil)
	q, ok := p.read(w, r, &req, &req.promSelect, func() (e *reqError) {
		if limit, e = intIn("limit", req.Limit, 1, maxJoins, 20); e == nil {
			e = p.metricIn(r, "/metric", req.Metric)
		}
		if e == nil && req.On != nil {
			e = rangeIf(req.With == nil || len(*req.On) > maxJoins, "/on", "on takes at most 50 labels, and only together with with")
			for i, l := range *req.On {
				e = firstError(e, textIn("/on/"+strconv.Itoa(i), l))
			}
		}
		var ms []promplan.Matcher
		if e == nil && req.With != nil {
			ms = req.With.Matchers
			e = p.metricIn(r, "/with/metric", req.With.Metric)
		}
		if e != nil {
			return e
		}
		var pe *promplan.PlanError
		if right, pe = promplan.ReadMatchers(ms, req.Filters); pe != nil { // the filters themselves were read before
			for i := range pe.Fields {
				pe.Fields[i].Pointer = "/with" + pe.Fields[i].Pointer
			}
			return planError(pe)
		}
		return p.reserved(r, "with/matchers", right.Selector(nameLabel))
	})
	if !ok {
		return
	}
	ctx, cancel := p.within(r)
	defer cancel()
	with := []any{}
	if req.With != nil {
		with = []any{req.With.Metric, req.On}
	}
	k := q.key("joins", keyText(req.Metric, with, limit), q.m.Key(), right.Key())
	out, err := lookIn(ctx, q, k, func(ctx context.Context) (*joinTables, error) { return q.joinTables(ctx, &req) },
		func(ctx context.Context, in *joinTables) (api.PromJoinsResponse, error) {
			return q.joins(ctx, in, right, &req, limit)
		})
	if err != nil {
		p.a.refuse(w, r, err)
		return
	}
	p.a.done(r, "prom_joins", q.rc, "with", req.With != nil, "joins", len(out.Joins))
	answerJSON(w, out)
}

// joinTables are what a request joins: the metric on the left, and one or many on the right.
type joinTables struct {
	left  *oneTable
	right []*pulsusdb.SeriesTable // by name
	cut   bool                    // some are missing on the right
	said  said
	at    oldest
}

func (q *promAsk) joinTables(ctx context.Context, req *promJoinsRequest) (*joinTables, error) {
	out := &joinTables{}
	var lent *seriesTables
	var with *oneTable
	var at time.Time
	g, gctx := errgroup.WithContext(ctx)
	both := func(f func() error) { g.Go(func() error { return q.p.a.caught(gctx, f) }) }
	both(func() (err error) {
		out.left, err = q.table(gctx, *req.Metric)
		return err
	})
	both(func() (err error) {
		if req.With != nil {
			with, err = q.table(gctx, *req.With.Metric)
		} else {
			lent, at, err = q.infoTables(gctx)
		}
		return err
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	out.at.add(out.left.at)
	out.said.texts(out.left.warnings)
	if with != nil {
		out.at.add(with.at)
		out.said.texts(with.warnings)
		out.right = []*pulsusdb.SeriesTable{with.SeriesTable}
		return out, nil
	}
	out.at.add(at)
	out.said.texts(lent.warnings)
	out.cut = lent.cut
	for name, t := range lent.of {
		if name != *req.Metric {
			out.right = append(out.right, t)
		}
	}
	slices.SortFunc(out.right, func(a, b *pulsusdb.SeriesTable) int { return strings.Compare(a.Metric, b.Metric) })
	return out, nil
}

// infoTables are those of the metrics that may lend a label, in one read. Too many or too large ones are left out, and that is
// said.
func (q *promAsk) infoTables(ctx context.Context) (*seriesTables, time.Time, error) {
	d := q.day()
	k := d.key("lenders")
	if v, at, ok := q.p.tables.get(k, infoAge); ok {
		return v.(*seriesTables), at, nil
	}
	counts, partial, err := q.seriesCounts(ctx)
	if err != nil {
		return nil, time.Time{}, err
	}
	var names []string
	for n, c := range counts {
		if strings.HasSuffix(n, infoSuffix) && c > 0 && c <= infoSeries && len(n) <= promplan.MaxLabelBytes && pulsusdb.CheckReserved("match", n) == nil {
			names = append(names, n)
		}
	}
	slices.SortFunc(names, func(a, b string) int { return cmp.Or(cmp.Compare(counts[b], counts[a]), strings.Compare(a, b)) })
	all, total := len(names), int64(0)
	for i, n := range names {
		if total += counts[n]; i == infoMetrics || total > infoTotal {
			names = names[:i]
			break
		}
	}
	match := make([]string, len(names))
	for i, n := range names {
		match[i] = ofMetric(n)
	}
	v, at, err := q.onceIn(ctx, &q.p.tables, k, infoAge, true, func(ctx context.Context) (found, error) {
		if len(match) == 0 {
			return found{v: &seriesTables{cut: partial.is, warnings: partial.warnings}, brief: partial.is}, nil
		}
		x, err := d.readTables(ctx, match, "")
		if err != nil {
			return found{}, err
		}
		t := x.v.(*seriesTables)
		t.cut = t.cut || partial.is || len(names) < all
		t.warnings = append(t.warnings[:len(t.warnings):len(t.warnings)], partial.warnings...)
		x.brief = x.brief || partial.is
		return x, nil
	})
	if err != nil {
		return nil, at, err
	}
	return v.(*seriesTables), at, nil
}

func (q *promAsk) joins(ctx context.Context, in *joinTables, right *promplan.Matchers, req *promJoinsRequest, limit int) (api.PromJoinsResponse, error) {
	out := api.PromJoinsResponse{Joins: []api.PromJoin{}}
	left, err := q.sideOf(ctx, in.left.SeriesTable, q.m)
	if err != nil {
		return out, err
	}
	partial := in.cut || !in.left.Complete
	for _, t := range in.right {
		r, err := q.sideOf(ctx, t, right)
		if err != nil {
			return out, err
		}
		partial = partial || !t.Complete
		p := pairing{ctx: ctx, left: left, right: r, named: req.With != nil, whole: in.left.Complete && t.Complete}
		j, offered := p.join(req.On)
		if ctx.Err() != nil {
			return out, ctx.Err()
		}
		if offered || p.named {
			out.Joins = append(out.Joins, j)
		}
	}
	slices.SortStableFunc(out.Joins, func(a, b api.PromJoin) int { return cmp.Compare(b.Paired, a.Paired) })
	if len(out.Joins) > limit {
		out.Joins, partial = slices.Clone(out.Joins[:limit]), true
	}
	out.AsOf, out.Completeness = in.at.ms(q.p.a.q.now()), partly(partial, in.said.said...)
	return out, nil
}

// joinSide is one of two metrics: its series under the matchers.
type joinSide struct {
	t      *pulsusdb.SeriesTable
	series []int
	labels map[string]*sideLabel // that some of these series have
}

type sideLabel struct {
	at       int     // among the table's labels
	counts   []int32 // series of each value; at 0 those without the label
	distinct int
	places   map[string]int // of the values that are there, once needed
}

func (q *promAsk) sideOf(ctx context.Context, t *pulsusdb.SeriesTable, m *promplan.Matchers) (*joinSide, error) {
	c, err := q.p.choose(ctx, t, m)
	if err != nil {
		return nil, err
	}
	counts, err := c.count(ctx, false)
	if err != nil {
		return nil, err
	}
	s := &joinSide{t: t, series: make([]int, 0, c.n), labels: map[string]*sideLabel{}}
	for i, state := range c.state {
		if state == 0 {
			s.series = append(s.series, i)
		}
	}
	for i, l := range t.Labels {
		if d := distinctOf(counts[i]); d > 0 && len(l.Name) <= promplan.MaxLabelBytes {
			without := int32(c.n) // #nosec G115 -- at most MaxLabelSeries
			for _, n := range counts[i] {
				without -= n
			}
			counts[i][0] = without
			s.labels[l.Name] = &sideLabel{at: i, counts: counts[i], distinct: d}
		}
	}
	return s, nil
}

func (s *joinSide) place(l *sideLabel, value string) (int, bool) {
	if l.places == nil {
		l.places = make(map[string]int, l.distinct)
		for i, v := range s.t.Labels[l.at].Values {
			if l.counts[i] > 0 {
				l.places[v] = i
			}
		}
	}
	i, ok := l.places[value]
	return i, ok
}

// common is a label of both sides.
type common struct {
	name          string
	left, right   *sideLabel // nil: the side has no such label
	both          int        // values of both
	reached       int        // series on the left whose value is on the right, having none being one if some there have none
	toLeft        []int      // the place on the left of each value of the right; -1: isn't there
	oneAtRight    bool       // all series there have the same value, so it may be just the address of that metric
	sharesSeveral bool       // reaches enough, by at least two values: it can carry a join alone
}

type pairing struct {
	ctx         context.Context
	left, right *joinSide
	named       bool // the metric on the right was named; else it is looked for one that lends a label
	whole       bool // all series of both were read
}

func (p *pairing) common(name string) common {
	c := common{name: name, left: p.left.labels[name], right: p.right.labels[name]}
	if c.right == nil {
		return c
	}
	values := p.right.t.Labels[c.right.at].Values
	c.toLeft = make([]int, len(values))
	c.oneAtRight = c.right.distinct == 1 && c.right.counts[0] == 0
	for i, v := range values {
		c.toLeft[i] = -1
		if i > 0 && (c.right.counts[i] == 0 || c.left == nil) {
			continue
		}
		if i == 0 { // to have none is the same on both sides
			c.toLeft[0] = 0
			if c.left != nil && c.right.counts[0] > 0 {
				c.reached += int(c.left.counts[0])
			}
			continue
		}
		if at, ok := p.left.place(c.left, v); ok {
			c.toLeft[i] = at
			c.both++
			c.reached += int(c.left.counts[at])
		}
	}
	c.sharesSeveral = c.both >= 2 && !p.low(c)
	return c
}

func (p *pairing) low(c common) bool {
	return c.reached*100 < dropReachPercent*len(p.left.series)
}

// join works out one entry. offered: the metric may be proposed to lend a label..
func (p *pairing) join(given *[]string) (out api.PromJoin, offered bool) {
	out = api.PromJoin{Metric: p.right.t.Metric, On: []string{}, Dropped: []string{}, Differ: []string{}, Shared: []api.PromJoinShared{}, Left: len(p.left.series)}
	var on []common
	names := make([]string, 0, len(p.right.labels))
	for n := range p.right.labels {
		if p.left.labels[n] != nil {
			names = append(names, n)
		}
	}
	slices.Sort(names)
	for _, n := range names {
		if p.ctx.Err() != nil {
			return out, false
		}
		c := p.common(n)
		if c.both == 0 {
			out.Differ = append(out.Differ, n)
			continue
		}
		on = append(on, c)
		out.Shared = append(out.Shared, api.PromJoinShared{Label: n, Both: c.both, Left: c.left.distinct, Right: c.right.distinct})
	}
	var x pairs
	switch {
	case given != nil:
		on = on[:0:0]
		for _, n := range *given {
			on = append(on, p.common(n))
		}
		x = p.pair(on)
	case len(on) > 0:
		x = p.pair(on)
		for p.whole {
			i := p.mayDrop(on, x)
			if i < 0 {
				break
			}
			out.Dropped = append(out.Dropped, on[i].name)
			on = slices.Delete(on, i, i+1)
			x = p.pair(on)
		}
	}
	for _, c := range on {
		out.On = append(out.On, c.name)
	}
	slices.Sort(out.Dropped)
	out.Paired, out.Many = x.paired, x.many()
	if p.whole {
		brings := append([]string{}, x.brings...)
		out.Brings = &brings
	}
	return out, given == nil && x.paired > 0 && (!p.whole || p.lends(x)) && p.tellsApart(on)
}

// tellsApart reports whether a label of on has two values or more on the right, whatever the filters. Otherwise the metric has the
// same for everybody: labels that say who gathered the series would give all of an estate the name of one agent.
func (p *pairing) tellsApart(on []common) bool {
	return slices.ContainsFunc(on, func(c common) bool { return len(p.right.t.Labels[c.right.at].Values) > 2 }) // the first is empty
}

// lends reports whether there is a label to be had that the left side doesn't have, with one value for every pair.
func (p *pairing) lends(x pairs) bool {
	return slices.ContainsFunc(x.brings, func(n string) bool { return p.left.labels[n] == nil })
}

// mayDrop is a label of on that only names the address of the metric on the right, so that comparing it keeps nearly all apart;
// -1 without one. All of these must hold, or series would silently be given what belongs to others: hardly any series on the left
// have a value of it that is there too; it has one single value on the right; a label stays that reaches enough by several values; and
// nothing gets ambiguous. A label that tells few series on the right apart from each other always stays, though most on the left
// then have no partner.
func (p *pairing) mayDrop(on []common, now pairs) int {
	var may []int
	for i, c := range on {
		stays := slices.IndexFunc(on, func(o common) bool { return o.sharesSeveral && o.name != c.name }) >= 0
		if p.low(c) && c.oneAtRight && stays {
			may = append(may, i)
		}
	}
	slices.SortStableFunc(may, func(a, b int) int { return cmp.Compare(on[a].reached, on[b].reached) })
	for _, i := range may {
		if p.ctx.Err() != nil {
			return -1
		}
		then := p.pair(slices.Delete(slices.Clone(on), i, i+1))
		if p.named {
			if then.manyLeft && !now.manyLeft || then.manyRight && !now.manyRight {
				continue
			}
		} else if !p.lends(then) {
			continue
		}
		return i
	}
	return -1
}

// pairs is what comes of pairing by some labels.
type pairs struct {
	paired              int // series on the left with a partner
	manyLeft, manyRight bool
	brings              []string // by name
}

func (x pairs) many() api.PromJoinMany {
	switch {
	case x.manyLeft && x.manyRight:
		return api.PromJoinManyBoth
	case x.manyLeft:
		return api.PromJoinManyLeft
	case x.manyRight:
		return api.PromJoinManyRight
	}
	return api.PromJoinManyNone
}

// pair finds for each series on the left those on the right with the same values of on. A label that a series doesn't have is
// empty, as the language has it.
func (p *pairing) pair(on []common) (out pairs) {
	type group struct {
		left  int
		right []int
	}
	key := make([]byte, 2*len(on))
	// keyOf writes the values of a series, by their places on the left; false: the left has no such value.
	keyOf := func(s *joinSide, i int, slots map[int][]int, toLeft bool) bool {
		clear(key)
		ok := true
		s.t.Each(i, func(label, value int) {
			for _, k := range slots[label] {
				at := value
				if toLeft {
					at = on[k].toLeft[value]
				}
				if at < 0 {
					ok = false
					return
				}
				binary.LittleEndian.PutUint16(key[2*k:], uint16(at)) // #nosec G115 -- a place in a table
			}
		})
		return ok
	}
	slotsOf := func(label func(common) *sideLabel) map[int][]int {
		slots := map[int][]int{}
		for k, c := range on {
			if l := label(c); l != nil {
				slots[l.at] = append(slots[l.at], k)
			}
		}
		return slots
	}
	groups := map[string]*group{}
	slots := slotsOf(func(c common) *sideLabel { return c.right })
	for n, i := range p.right.series {
		if n%checkEvery == 0 && p.ctx.Err() != nil {
			return out
		}
		if !keyOf(p.right, i, slots, true) {
			continue
		}
		g := groups[string(key)]
		if g == nil {
			g = &group{}
			groups[string(key)] = g
		}
		g.right = append(g.right, i)
	}
	slots = slotsOf(func(c common) *sideLabel { return c.left })
	for n, i := range p.left.series {
		if n%checkEvery == 0 && p.ctx.Err() != nil {
			return out
		}
		keyOf(p.left, i, slots, false)
		if g := groups[string(key)]; g != nil {
			g.left++
			out.paired++
		}
	}
	if out.paired == 0 {
		return out
	}
	differs := make([]bool, len(p.right.t.Labels)) // the label, among partners of one series
	had := make([]bool, len(differs))              // some partner has it
	first := make([]int, len(differs))
	n := 0
	for _, g := range groups {
		if g.left == 0 {
			continue
		}
		out.manyLeft, out.manyRight = out.manyLeft || g.left > 1, out.manyRight || len(g.right) > 1
		p.right.t.Each(g.right[0], func(label, _ int) { had[label] = true })
		for _, i := range g.right[1:] {
			if n++; n%checkEvery == 0 && p.ctx.Err() != nil {
				return out
			}
			p.right.t.Each(g.right[0], func(label, value int) { first[label] = value })
			p.right.t.Each(i, func(label, value int) {
				differs[label] = differs[label] || first[label] != value
				first[label] = 0
			})
			p.right.t.Each(g.right[0], func(label, _ int) {
				differs[label] = differs[label] || first[label] != 0 // the other one hasn't it
				first[label] = 0
			})
		}
	}
	for name, l := range p.right.labels {
		if had[l.at] && !differs[l.at] && !slices.ContainsFunc(on, func(c common) bool { return c.name == name }) {
			out.brings = append(out.brings, name)
		}
	}
	slices.Sort(out.brings)
	return out
}
