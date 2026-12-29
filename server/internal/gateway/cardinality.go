package gateway

import (
	"cmp"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/logfields"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// How many series there are (T07-034): GET /api/dash/v1/prom/cardinality, per metric, and
// …/cardinality/{metric}, per label. Both are about now: the database keeps no such numbers of the past.

const (
	maxNames        = 50
	labelTopValues  = 5
	selectorTimeout = 10 * time.Second
	countByName     = "count by (__name__) ("
)

// metricCounts is a kept answer: all metrics of the source or of a selector, most series first.
type metricCounts struct {
	at     int64
	counts pulsusdb.SeriesCounts
}

func (a *analysisRoutes) serveCardinality(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query()
	prefix, names, match, limit := p.Get("prefix"), p["name"], p.Get("match"), 100
	tenant, e := tenantParam(r)
	if e == nil && p.Get("limit") != "" {
		n, err := strconv.Atoi(p.Get("limit"))
		if err != nil {
			e = fieldError("/limit", "field.type", "limit is missing or malformed")
		} else {
			limit, e = limitParam(&n)
		}
	}
	if e == nil {
		e = firstError(rangeIf(len(prefix) > maxNameBytes, "/prefix", "prefix must be at most 256 bytes"),
			rangeIf(len(names) > maxNames, "/name", "at most 50 names"),
			rangeIf(slices.ContainsFunc(names, func(n string) bool { return len(n) > maxNameBytes }), "/name", "a name must be at most 256 bytes"), rangeIf(len(match) > maxQueryBytes, "/match", "match must be at most 65536 bytes"))
	}
	if e == nil && match != "" {
		if v := pulsusdb.CheckReserved("match", match); v != nil {
			e = a.q.failure(r.Context(), v)
		} else if _, pe := promplan.SubstituteSelector(match, nil); pe != nil {
			e = fieldError("/match", "query.invalid", "match must be one selector, such as {job=\"api\"}")
		}
	}
	if e != nil {
		writeReqError(w, e)
		return
	}
	rc, ok := a.prepared(w, r, tenant, func(e *reqError) { writeReqError(w, e) })
	if !ok {
		return
	}
	v, err := a.lately(r.Context(), key(rc, "metrics", match), func(ctx context.Context) (any, error) {
		now := a.q.now()
		read := a.q.d.PulsusDB.SeriesCounts
		if match != "" {
			read = func(ctx context.Context, rc *core.RequestCtx) (*pulsusdb.SeriesCounts, error) {
				return a.countMatched(ctx, rc, match, now)
			}
		}
		c, err := read(ctx, rc)
		if err != nil {
			return nil, err
		}
		slices.SortStableFunc(c.Metrics, func(a, b pulsusdb.MetricCount) int {
			return cmp.Or(cmp.Compare(b.Series, a.Series), cmp.Compare(a.Name, b.Name))
		})
		return &metricCounts{now.UnixMilli(), *c}, nil
	}, rc)
	if err != nil {
		a.refuse(w, r, err)
		return
	}
	m := v.(*metricCounts)
	out := api.PromCardinalityResponse{Total: api.SeriesTotals{Metrics: len(m.counts.Metrics), Series: m.counts.Series}, Top: []api.MetricSeries{},
		AsOf: m.at, Completeness: toAPI(m.counts.Completeness)}
	for _, x := range m.counts.Metrics {
		if !strings.HasPrefix(x.Name, prefix) || len(names) > 0 && !slices.Contains(names, x.Name) {
			continue
		}
		out.Matched.Metrics++
		out.Matched.Series += x.Series
		if len(out.Top) < limit {
			out.Top = append(out.Top, api.MetricSeries{Name: x.Name, Series: x.Series})
		}
	}
	answerJSON(w, out)
}

// lately answers a kept value, or runs work in a place and keeps what it gives.
func (a *analysisRoutes) lately(ctx context.Context, key string, work func(context.Context) (any, error), rc *core.RequestCtx) (any, error) {
	if v, ok := a.recent.get(key); ok {
		return v, nil
	}
	return a.run(ctx, key, func(ctx context.Context) (v any, err error) {
		err = a.turns(rc).read(ctx, func() error {
			v, err = work(ctx)
			return err
		})
		if err == nil {
			a.recent.put(key, v)
		}
		return v, err
	})
}

// refuse answers an error of the reads. The query is ours, and a selector was checked before, so the
// database's words about it would only confuse.
func (a *analysisRoutes) refuse(w http.ResponseWriter, r *http.Request, err error) {
	if r.Context().Err() != nil {
		return
	}
	switch k := kindOf(err); k {
	case pulsusdb.KindQueryInvalid, pulsusdb.KindTooBroad:
		err = pulsusdb.NewError(k)
	}
	writeReqError(w, a.q.failure(r.Context(), err))
}

func (a *analysisRoutes) countMatched(ctx context.Context, rc *core.RequestCtx, match string, now time.Time) (*pulsusdb.SeriesCounts, error) {
	ctx, cancel := context.WithTimeout(ctx, selectorTimeout)
	defer cancel()
	rs, err := a.q.d.PulsusDB.Query(ctx, rc, pulsusdb.InstantQuery{Query: countByName + match + ")", At: now, Timeout: selectorTimeout})
	if err != nil {
		return nil, err
	}
	defer func() { _ = rs.Close() }()
	out := &pulsusdb.SeriesCounts{}
	for {
		s, err := rs.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		if len(s.Values) == 0 || !s.Present[0] {
			continue
		}
		m := pulsusdb.MetricCount{Series: int64(s.Values[0])}
		for _, l := range s.Labels {
			if l.Name == "__name__" {
				m.Name = l.Value
			}
		}
		out.Series += m.Series
		out.Metrics = append(out.Metrics, m)
	}
	out.Completeness = rs.Completeness()
	return out, nil
}

func (a *analysisRoutes) serveMetricCardinality(w http.ResponseWriter, r *http.Request) {
	metric := chi.URLParam(r, "metric")
	if r.URL.RawPath != "" { // then the parameter still has its escapes
		if m, err := url.PathUnescape(metric); err == nil {
			metric = m
		}
	}
	tenant, e := tenantParam(r)
	if e == nil && (metric == "" || len(metric) > maxNameBytes) {
		e = fieldError("/metric", "field.range", "metric must be 1 to 256 bytes")
	}
	if e != nil {
		writeReqError(w, e)
		return
	}
	rc, ok := a.prepared(w, r, tenant, func(e *reqError) { writeReqError(w, e) })
	if !ok {
		return
	}
	v, err := a.lately(r.Context(), key(rc, "labels", metric), func(ctx context.Context) (any, error) {
		now := a.q.now()
		c, err := a.q.d.PulsusDB.MetricLabels(ctx, rc, metric, now)
		if err != nil {
			return nil, err
		}
		return toMetricCardinality(metric, now.UnixMilli(), c), nil
	}, rc)
	if err != nil {
		a.refuse(w, r, err)
		return
	}
	answerJSON(w, v)
}

func toMetricCardinality(metric string, at int64, c *pulsusdb.LabelCounts) *api.PromMetricCardinalityResponse {
	out := &api.PromMetricCardinalityResponse{Metric: metric, Series: c.Series, Complete: c.Complete, Labels: []api.LabelCardinality{}, AsOf: at,
		Completeness: toAPI(c.Completeness)}
	for name, values := range c.Values {
		l := api.LabelCardinality{Name: name, Distinct: len(values), Top: []api.LabelValueSeries{}}
		vs := make([]logfields.Value, 0, len(values))
		for v, n := range values {
			if len(v) <= logfields.MaxValueBytes {
				vs = append(vs, logfields.Value{Value: v, Lines: n})
			}
		}
		logfields.SortValues(vs)
		for _, v := range vs[:min(labelTopValues, len(vs))] {
			l.Top = append(l.Top, api.LabelValueSeries{Value: v.Value, Series: v.Lines})
		}
		out.Labels = append(out.Labels, l)
	}
	slices.SortFunc(out.Labels, func(a, b api.LabelCardinality) int {
		return cmp.Or(cmp.Compare(b.Distinct, a.Distinct), cmp.Compare(a.Name, b.Name))
	})
	return out
}
