package gateway

import (
	"cmp"
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// POST prom/facets (T07-037): the labels and values of one metric under matchers. Its series are read once into a table, which
// is kept, and everything is counted in it, so a page may ask at each press.

const (
	lastDay    = 24 * time.Hour // of a longer time range: which series there are
	maxFacets  = 500            // values
	checkEvery = 1024           // series between two looks at the clock
)

// seriesTables are the tables of one read.
type seriesTables struct {
	of       map[string]*pulsusdb.SeriesTable
	cut      bool     // some are missing, or lack series
	warnings []string // of the source
}

// day is q for at most the last day of its time.
func (q *promAsk) day() *promAsk {
	d := *q
	d.s.from = max(q.s.from, q.s.to-lastDay.Milliseconds())
	d.pre = key(q.rc, "prom", d.s.key())
	return &d
}

// readTables reads the series that match into tables; with metric they are all of that one.
func (q *promAsk) readTables(ctx context.Context, match []string, metric string) (found, error) {
	m := q.match("", 0)
	m.Match = match
	tables, cut, comp, err := q.p.a.q.d.PulsusDB.SeriesTables(ctx, q.rc, m, metric)
	if err != nil {
		return found{}, err
	}
	n, size := 0, 0
	for _, t := range tables {
		n += t.Series()
		size += t.Bytes()
	}
	out := &seriesTables{of: tables, cut: cut || comp.Truncated}
	partial := !cut && comp.Truncated || len(comp.Warnings) > 0
	if cut || n >= pulsusdb.MaxLabelSeries { // then one of the warnings is about that
		partial = len(comp.Warnings) > 1
	}
	if partial {
		out.cut, out.warnings = true, comp.Warnings
	}
	return found{out, size, partial}, nil
}

func ofMetric(name string) string {
	none, _ := promplan.ReadMatchers(nil, nil)
	return none.Selector(nameLabel, promplan.Matcher{Label: nameLabel, Op: "=", Value: name})
}

// oneTable is the table of a metric.
type oneTable struct {
	*pulsusdb.SeriesTable
	warnings []string
	at       time.Time
}

// table is that of one metric, all of its series: matchers are tried on it here.
func (q *promAsk) table(ctx context.Context, metric string) (*oneTable, error) {
	d := q.day()
	v, at, err := q.onceIn(ctx, &q.p.tables, d.key("table", metric), promListAge, true, func(ctx context.Context) (found, error) {
		return d.readTables(ctx, []string{ofMetric(metric)}, metric)
	})
	if err != nil {
		return nil, err
	}
	x := v.(*seriesTables)
	return &oneTable{x.of[metric], x.warnings, at}, nil
}

// chosen says of each series of a table whether matchers let it through.
type chosen struct {
	t *pulsusdb.SeriesTable
	// state of a series: 0 all let it through; i only those of the label at i-1 don't; -1 none of that.
	state []int32
	n     int // with state 0
}

// choose tries matchers on the values of a table, each once: that is all that a pattern costs. It ends with ctx, and after
// the time that a request has for it.
func (p *promReads) choose(ctx context.Context, t *pulsusdb.SeriesTable, m *promplan.Matchers) (*chosen, error) {
	tctx, cancel := context.WithTimeout(ctx, p.look)
	defer cancel()
	out := &chosen{t: t, state: make([]int32, t.Series())}
	for _, x := range m.Tests() {
		label := t.Find(x.Label)
		values := []string{""}
		if x.Label == nameLabel {
			values[0] = t.Metric
		} else if label >= 0 {
			values = t.Labels[label].Values
		}
		through := make([]bool, len(values))
		for i, v := range values {
			if tctx.Err() != nil {
				return nil, cmp.Or(ctx.Err(), error(pulsusdb.NewError(pulsusdb.KindTimeout)))
			}
			p.tried.Add(1)
			through[i] = x.Matches(v)
		}
		var of []uint16
		if label >= 0 {
			of = t.Column(label)
		}
		for i := range out.state {
			v := uint16(0)
			if of != nil {
				v = of[i]
			}
			switch own := int32(label + 1); { // #nosec G115 -- a small number
			case through[v]:
			case x.Own && own > 0 && (out.state[i] == 0 || out.state[i] == own):
				out.state[i] = own
			default:
				out.state[i] = -1
			}
		}
	}
	for _, s := range out.state {
		if s == 0 {
			out.n++
		}
	}
	return out, ctx.Err()
}

// count is how many series have each value of each label. With others the matchers of a label don't count for its own values.
func (c *chosen) count(ctx context.Context, others bool) ([][]int32, error) {
	out := make([][]int32, len(c.t.Labels))
	for i, l := range c.t.Labels {
		out[i] = make([]int32, len(l.Values))
	}
	for i, s := range c.state {
		if i%checkEvery == 0 && ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if s < 0 || s > 0 && !others {
			continue
		}
		c.t.Each(i, func(label, value int) {
			if s == 0 || int(s) == label+1 {
				out[label][value]++
			}
		})
	}
	return out, nil
}

func distinctOf(counts []int32) (n int) {
	for _, c := range counts {
		if c > 0 {
			n++
		}
	}
	return n
}

// lookIn does work on tables that are in memory. It is one run for all who ask the same, has a place as a read does, and ends
// when nobody waits for it. get reads the tables that aren't there yet.
func lookIn[S, T any](ctx context.Context, q *promAsk, key string, get func(context.Context) (S, error), work func(context.Context, S) (T, error)) (T, error) {
	v, err := q.p.a.run(ctx, key, func(ctx context.Context) (any, error) {
		in, err := get(ctx)
		if err != nil {
			return nil, err
		}
		var out T
		err = q.t.read(ctx, func() (err error) {
			out, err = work(ctx, in)
			return err
		})
		return out, tooLateOr(ctx, err)
	})
	if err != nil {
		var none T
		return none, tooLateOr(ctx, err)
	}
	return v.(T), nil
}

// keyText is a key for what a route was asked for beside the time and the matchers.
func keyText(v ...any) string {
	b, _ := json.Marshal(v) // texts and numbers
	return string(b)
}

type promFacetsRequest struct {
	promSelect
	Metric   *string   `json:"metric"`
	Label    *string   `json:"label"`
	Contains *string   `json:"contains"`
	Only     *[]string `json:"only"`
	Limit    *int      `json:"limit"`
}

// metricIn checks the name of a metric in the body.
func (p *promReads) metricIn(r *http.Request, pointer string, v *string) *reqError {
	if v == nil {
		return required(strings.TrimPrefix(pointer, "/"), false)
	}
	return firstError(textIn(pointer, *v), p.reserved(r, strings.TrimPrefix(pointer, "/"), *v))
}

func (p *promReads) serveFacets(w http.ResponseWriter, r *http.Request) {
	var req promFacetsRequest
	limit := 0
	q, ok := p.read(w, r, &req, &req.promSelect, func() (e *reqError) {
		if limit, e = intIn("limit", req.Limit, 1, maxFacets, 200); e == nil {
			e = p.metricIn(r, "/metric", req.Metric)
		}
		if e == nil && req.Label != nil {
			e = textIn("/label", *req.Label)
		}
		if e == nil && req.Contains != nil {
			e = firstError(textIn("/contains", *req.Contains), rangeIf(req.Label == nil || req.Only != nil, "/contains", "contains is for the values of label, without only"))
		}
		if e == nil && req.Only != nil {
			e = rangeIf(req.Label == nil || len(*req.Only) == 0 || len(*req.Only) > maxHeadValues, "/only", "only takes 1 to 20 values of label")
			for i, v := range *req.Only {
				e = firstError(e, textIn("/only/"+strconv.Itoa(i), v))
			}
		}
		return e
	})
	if !ok {
		return
	}
	ctx, cancel := p.within(r)
	defer cancel()
	k := q.key("facets", keyText(req.Metric, req.Label, req.Contains, req.Only, limit), q.m.Key())
	out, err := lookIn(ctx, q, k, func(ctx context.Context) (*oneTable, error) { return q.table(ctx, *req.Metric) },
		func(ctx context.Context, t *oneTable) (api.PromFacetsResponse, error) {
			return q.facets(ctx, t, &req, limit)
		})
	if err != nil {
		p.a.refuse(w, r, err)
		return
	}
	p.a.done(r, "prom_facets", q.rc, "series", out.Series, "matched", out.Matched, "complete", out.Complete)
	answerJSON(w, out)
}

func (q *promAsk) facets(ctx context.Context, t *oneTable, req *promFacetsRequest, limit int) (api.PromFacetsResponse, error) {
	out := api.PromFacetsResponse{Metric: t.Metric, Series: t.Series(), Complete: t.Complete, Labels: []api.PromFacetLabel{},
		AsOf: t.at.UnixMilli(), Completeness: partly(!t.Complete, t.warnings...)}
	c, err := q.p.choose(ctx, t.SeriesTable, q.m)
	if err != nil {
		return out, err
	}
	counts, err := c.count(ctx, true)
	if err != nil {
		return out, err
	}
	out.Matched = c.n
	for i, l := range t.Labels {
		if len(l.Name) <= promplan.MaxLabelBytes {
			out.Labels = append(out.Labels, api.PromFacetLabel{Name: l.Name, Distinct: distinctOf(counts[i])})
		}
	}
	slices.SortFunc(out.Labels, func(a, b api.PromFacetLabel) int { return strings.Compare(a.Name, b.Name) })
	if req.Label == nil {
		return out, nil
	}
	vs := &api.PromFacetValues{Label: *req.Label, Items: []api.PromFacetValue{}}
	out.Values = vs
	var values []string
	var series []int32
	if i := t.Find(*req.Label); i >= 0 {
		values, series = t.Labels[i].Values, counts[i]
	}
	vs.Distinct = distinctOf(series)
	if req.Only != nil {
		for _, v := range *req.Only {
			x := api.PromFacetValue{Value: v}
			if i := slices.Index(values, v); i > 0 && series[i] > 0 {
				x.Series = int(series[i])
				vs.Found++
			}
			vs.Items = append(vs.Items, x)
		}
		return out, nil
	}
	matches := func(string) bool { return true }
	if req.Contains != nil {
		matches = containing(*req.Contains).MatchString
	}
	for i, v := range values {
		if i%checkEvery == 0 && ctx.Err() != nil {
			return out, ctx.Err()
		}
		if series[i] > 0 && len(v) <= promplan.MaxLabelBytes && matches(v) {
			vs.Items = append(vs.Items, api.PromFacetValue{Value: v, Series: int(series[i])})
		}
	}
	vs.Found = len(vs.Items)
	slices.SortFunc(vs.Items, func(a, b api.PromFacetValue) int {
		return cmp.Or(cmp.Compare(b.Series, a.Series), strings.Compare(a.Value, b.Value))
	})
	vs.Items = slices.Clone(vs.Items[:min(limit, len(vs.Items))])
	return out, nil
}
