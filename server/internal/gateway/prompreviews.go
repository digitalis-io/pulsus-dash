package gateway

import (
	"cmp"
	"context"
	"errors"
	"io"
	"math"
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

// POST prom/previews (T07-038): small charts of some metrics. One query draws up to twelve of them, each by its concrete name:
// a selector that finds names by a pattern would touch whatever fits it.

const (
	maxPreviews   = 12 // of a request, and of a query
	previewPoints = 60
	previewSeries = 3000 // of a metric; one with more has no small chart
	batchSeries   = 5000 // of a query
	batchBytes    = 64 << 10
	previewAge    = time.Minute
	chartTimeout  = 10 * time.Second // of a query
	previewLabel  = "pulsus_dash_preview"
)

// preview is a small chart as it is kept: points, or why there are none.
type preview struct {
	points []*float64
	reason api.PromPreviewReason
	apart  apart
}

func (x *preview) bytes() int { return 24*len(x.points) + keptPerText }

// previewGrid is the times of the points.
type previewGrid struct{ from, to, step int64 }

// gridOf is 60 points to the end of a stretch, over its last day at most.
func gridOf(s stretch) previewGrid {
	span := min(s.to-s.from, lastDay.Milliseconds())
	step := (span/1000 + previewPoints - 1) / previewPoints * 1000
	return previewGrid{s.to - (previewPoints-1)*step, s.to, step}
}

// drawn is a metric to be drawn: series are read of its own name, but for a histogram, which has none under it.
type drawn struct {
	name   string // as asked
	series int64
	expr   string
}

// drawnOf is what a metric's small chart shows: the rate of a counter, how often a histogram was written to, else the average.
func drawnOf(name string, types listedTypes, m *promplan.Matchers, window string) (of string, expr string) {
	selector := func(n string) string {
		return m.Selector(nameLabel, promplan.Matcher{Label: nameLabel, Op: "=", Value: n})
	}
	switch types.of(name) {
	case promplan.MetricHistogram:
		name = strings.TrimSuffix(name, "_bucket") + "_count"
		fallthrough
	case promplan.MetricCounter:
		return name, "sum(rate(" + selector(name) + "[" + window + "]))"
	}
	return name, "avg(" + selector(name) + ")"
}

// batches are the queries that draw them: each of at most 12 metrics, 5,000 series, and a bounded length.
func batches(ds []drawn) (out [][]drawn) {
	var series int64
	bytes := 0
	for _, d := range ds {
		last := len(out) - 1
		if last < 0 || len(out[last]) == maxPreviews || series+d.series > batchSeries || bytes+len(d.expr) > batchBytes {
			out, series, bytes, last = append(out, nil), 0, 0, last+1
		}
		out[last] = append(out[last], d)
		series += d.series
		bytes += len(d.expr)
	}
	return out
}

// previewQuery marks each part by a label, since what they give has none.
func previewQuery(batch []drawn) string {
	var b strings.Builder
	for i, d := range batch {
		if i > 0 {
			b.WriteString(" or ")
		}
		b.WriteString("label_replace(" + d.expr + `, "` + previewLabel + `", "` + strconv.Itoa(i) + `", "", "")`)
	}
	return b.String()
}

type promPreviewsRequest struct {
	promSelect
	Names *[]string `json:"names"`
}

func (p *promReads) servePreviews(w http.ResponseWriter, r *http.Request) {
	var req promPreviewsRequest
	q, ok := p.read(w, r, &req, &req.promSelect, func() (e *reqError) {
		if req.Names == nil {
			return required("names", false)
		}
		e = rangeIf(len(*req.Names) == 0 || len(*req.Names) > maxPreviews, "/names", "1 to 12 names")
		for i, n := range *req.Names {
			e = firstError(e, textIn("/names/"+strconv.Itoa(i), n))
		}
		return e
	})
	if !ok {
		return
	}
	ctx, cancel := p.within(r)
	defer cancel()
	q.m = q.m.Without(nameLabel) // names are which metrics
	grid := gridOf(q.s)
	have, at, err := q.previews(ctx, *req.Names, grid)
	if err != nil {
		p.a.refuse(w, r, err)
		return
	}
	if r.Context().Err() != nil {
		return
	}
	out := api.PromPreviewsResponse{Step: grid.step, From: grid.from, To: grid.to, Previews: []api.PromPreview{}, AsOf: at.ms(p.a.q.now())}
	var of parts
	failed := 0
	for _, n := range *req.Names {
		x := have[n]
		if x == nil {
			x = &preview{reason: api.PromPreviewReasonFailed}
		}
		v := api.PromPreview{Name: n}
		if x.reason != "" {
			v.Reason = &x.reason
		} else {
			v.Points = &x.points
		}
		if x.reason == api.PromPreviewReasonFailed {
			failed++
		}
		of.add(x.apart)
		out.Previews = append(out.Previews, v)
	}
	out.Completeness = partly(failed > 0 || of.partial, of.said.said...)
	p.a.done(r, "prom_previews", q.rc, "names", len(*req.Names), "failed", failed)
	answerJSON(w, out)
}

// previews are the small charts of names. One that isn't among them wasn't read, for want of a place or of time; an error is
// that none was.
func (q *promAsk) previews(ctx context.Context, names []string, grid previewGrid) (map[string]*preview, oldest, error) {
	k := &q.p.previews
	have := map[string]*preview{}
	var asOf oldest
	keyOf := func(name string) string { return q.key("preview", name, q.m.Key()) }
	names = slices.Compact(slices.Sorted(slices.Values(names))) // so that the same ones make the same queries
	names = slices.DeleteFunc(names, func(n string) bool {
		if pulsusdb.CheckReserved("names", n) != nil { // it may not be sent; the others are drawn
			have[n] = &preview{reason: api.PromPreviewReasonFailed}
			return true
		}
		v, at, ok := k.get(keyOf(n), previewAge)
		if ok {
			have[n] = v.(*preview)
			asOf.add(at)
		}
		return ok
	})
	if len(names) == 0 {
		return have, asOf, nil
	}
	ds, without, of, err := q.drawn(ctx, names, grid)
	if err != nil {
		return nil, asOf, err
	}
	for n, why := range without {
		have[n] = &preview{reason: why}
	}
	bs := batches(ds)
	type result struct {
		of  map[string]*preview
		at  time.Time
		err error
	}
	results := make([]result, len(bs))
	q.each(ctx, len(bs), func(ctx context.Context, i int) bool {
		x := &results[i]
		var v any
		// By the query, not by the names: the type of a metric may be known only later.
		v, x.at, x.err = q.onceIn(ctx, k, q.key("previews", previewQuery(bs[i])), previewAge, true, func(ctx context.Context) (found, error) {
			got, err := q.draw(ctx, bs[i], grid)
			if err != nil {
				return found{}, err
			}
			brief := of.is
			for _, x := range got {
				brief = brief || x.apart.is
			}
			for n, x := range got {
				k.put(q.rc.Tenant.Binding.ID, keyOf(n), found{x, x.bytes(), brief})
			}
			return found{got, 0, brief}, nil
		})
		if x.err != nil {
			return ends(x.err)
		}
		x.of = v.(map[string]*preview)
		return false
	})
	for _, x := range results {
		if err = cmp.Or(err, x.err); x.of == nil {
			continue
		}
		asOf.add(x.at)
		for n, p := range x.of {
			have[n] = p
		}
	}
	if len(have) == 0 {
		return nil, asOf, cmp.Or(err, error(pulsusdb.NewError(pulsusdb.KindTimeout)))
	}
	return have, asOf, nil
}

// drawn is how to draw names, and why some aren't. Without the number of series nothing is drawn; without the types
// their names have to do, for a moment.
func (q *promAsk) drawn(ctx context.Context, names []string, grid previewGrid) (out []drawn, without map[string]api.PromPreviewReason, of apart, err error) {
	var counts map[string]int64
	var about map[string]pulsusdb.MetricMetadata
	var ofTypes apart
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		return q.p.a.caught(gctx, func() (err error) { counts, of, err = q.seriesCounts(gctx); return err })
	})
	g.Go(func() error {
		return q.p.a.caught(gctx, func() (err error) {
			if about, ofTypes, err = q.metadata(gctx); err != nil && gctx.Err() == nil {
				ofTypes.is, err = true, nil
			}
			return err
		})
	})
	if err = g.Wait(); err != nil {
		return nil, nil, of, err
	}
	types := typesOf(about)
	window := promplan.FormatDuration(promplan.RateWindowMs(grid.step, 0))
	without = map[string]api.PromPreviewReason{}
	for _, n := range names {
		read, expr := drawnOf(n, types, q.m, window)
		series, known := counts[read]
		switch {
		case series > previewSeries:
			without[n] = api.PromPreviewReasonTooMany
		case !known && of.is: // it may be a large one
			without[n] = api.PromPreviewReasonFailed
		default:
			out = append(out, drawn{n, series, expr})
		}
	}
	return out, without, apart{of.is || ofTypes.is, nil}, nil
}

// draw runs one query. What the source can't draw has failed, which is an answer as any other: it isn't tried again soon.
func (q *promAsk) draw(ctx context.Context, batch []drawn, grid previewGrid) (map[string]*preview, error) {
	out := make(map[string]*preview, len(batch))
	for _, d := range batch {
		out[d.name] = &preview{reason: api.PromPreviewReasonNoData}
	}
	qctx, cancel := context.WithTimeout(ctx, chartTimeout)
	defer cancel()
	of, err := q.points(qctx, batch, grid, out)
	if errors.Is(ctx.Err(), context.Canceled) {
		return nil, ctx.Err()
	}
	if kindOf(err) == pulsusdb.KindBusy { // it wasn't tried
		return nil, err
	}
	for _, d := range batch {
		if err != nil {
			out[d.name] = &preview{reason: api.PromPreviewReasonFailed}
		}
		out[d.name].apart = of
	}
	return out, nil
}

func (q *promAsk) points(ctx context.Context, batch []drawn, grid previewGrid, out map[string]*preview) (apart, error) {
	now := q.p.a.q.now().UnixMilli()
	end := grid.to
	if end > now { // the stretch goes up to the grid of times; what is to come isn't drawn
		end = max(grid.from, grid.to-(grid.to-now+grid.step-1)/grid.step*grid.step)
	}
	rs, err := q.p.a.q.d.PulsusDB.QueryRange(ctx, q.rc, pulsusdb.RangeQuery{Query: previewQuery(batch), Start: time.UnixMilli(grid.from), End: time.UnixMilli(end),
		StepMs: grid.step, Timeout: chartTimeout, MaxBodyBytes: 1 << 20, Decode: pulsusdb.DecodeLimits{MaxSeries: len(batch)}})
	if err != nil {
		return apart{}, err
	}
	defer func() { _ = rs.Close() }()
	for {
		s, err := rs.Next()
		if errors.Is(err, io.EOF) {
			c := rs.Completeness()
			return apart{c.Truncated || len(c.Warnings) > 0, c.Warnings}, nil
		}
		if err != nil {
			return apart{}, err
		}
		i := -1
		for _, l := range s.Labels {
			if l.Name == previewLabel {
				i, err = strconv.Atoi(l.Value)
			}
		}
		if err != nil || i < 0 || i >= len(batch) {
			return apart{}, pulsusdb.NewError(pulsusdb.KindProtocol)
		}
		points, some := make([]*float64, previewPoints), false
		for k, v := range s.Values {
			if s.Present[k] && !math.IsNaN(v) && !math.IsInf(v, 0) {
				points[k], some = &v, true
			}
		}
		if some {
			out[batch[i].name] = &preview{points: points}
		}
	}
}
