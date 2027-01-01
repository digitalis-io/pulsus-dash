package gateway

import (
	"cmp"
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/sync/errgroup"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

const (
	sampleMetrics = 150
	sampleSeries  = 20 // of each at most
	helpBytes     = 300
)

// apart is what the source said of a read that gave only a part of what it has.
type apart struct {
	is       bool
	warnings []string
}

func apartOf(c pulsusdb.Completeness, n, limit int) apart {
	if !partlyRead(c, n, limit) {
		return apart{}
	}
	return apart{true, c.Warnings}
}

// parts collects that of the reads that an answer is made from.
type parts struct {
	partial bool
	said
}

func (p *parts) add(xs ...apart) {
	for _, x := range xs {
		p.partial = p.partial || x.is
		p.texts(x.warnings)
	}
}

// startAnswer is one half of the start, as it is sent. partial: something is missing from it.
type startAnswer struct {
	body    []byte
	partial bool
}

// serveStart is GET prom/start (T07-036). Its halves are two answers, so that the metrics, which take a moment, don't
// wait for the labels, which take seconds.
func (p *promReads) serveStart(w http.ResponseWriter, r *http.Request) {
	refuse := func(e *reqError) { writeReqError(w, e) }
	tenant, e := tenantParam(r)
	want := r.URL.Query().Get("want")
	if e == nil {
		e = rangeIf(want != "metrics" && want != "labels", "/want", "want must be metrics or labels")
	}
	if e != nil {
		refuse(e)
		return
	}
	rc, ok := p.a.prepared(w, r, tenant, refuse)
	if !ok {
		return
	}
	now := p.a.q.now()
	none, _ := promplan.ReadMatchers(nil, nil)
	q := p.asking(rc, none, stretch{now.Add(-time.Hour).UnixMilli(), now.UnixMilli()}.onGrid())
	k := key(rc, "prom start", want)
	work := func(ctx context.Context) (any, error) { return q.start(ctx, k, want) }
	v, at, kept := p.kept.get(k, promStartOldest)
	if !kept {
		ctx, cancel := p.within(r)
		defer cancel()
		var err error
		if v, err = p.a.run(ctx, k, work); err != nil {
			p.a.refuse(w, r, tooLateOr(ctx, err))
			return
		}
	} else if now.Sub(at) >= promStartFresh && p.mayRenew(k, now) {
		// It waits itself, so the run goes on when the one who asked has gone; it has the time and the places of any other.
		go func() { _, _ = p.a.run(context.WithoutCancel(r.Context()), k, work) }()
	}
	x := v.(*startAnswer)
	p.a.done(r, "prom_start", rc, "want", want, "bytes", len(x.body), "kept", kept, "partial", x.partial)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(x.body)
}

// mayRenew reports whether a renewal should begin: not while there is one, nor soon after one that failed.
func (p *promReads) mayRenew(key string, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if at, ok := p.renewed[key]; ok && now.Sub(at) < promRetry {
		return false
	}
	for k, at := range p.renewed {
		if now.Sub(at) >= promRetry {
			delete(p.renewed, k)
		}
	}
	p.renewed[key] = now
	return true
}

// start reads one half and keeps it, unless something is missing from it and there is a whole one.
func (q *promAsk) start(ctx context.Context, key, want string) (*startAnswer, error) {
	k := &q.p.kept
	if v, _, ok := k.get(key, promPartialAge); ok { // by a run that ended just now
		return v.(*startAnswer), nil
	}
	half := q.startMetrics
	if want == "labels" {
		half = q.startLabels
	}
	body, partial, err := half(ctx)
	if err != nil {
		return nil, tooLateOr(ctx, err)
	}
	b, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	if partial {
		if v, _, ok := k.get(key, promStartOldest); ok && !v.(*startAnswer).partial {
			return v.(*startAnswer), nil
		}
	}
	out := &startAnswer{b, partial}
	k.put(q.rc.Tenant.Binding.ID, key, found{out, len(b), partial})
	return out, nil
}

// gather runs reads at once. The first says whether there is an answer at all; what another one couldn't read is
// missing[its name].
func (q *promAsk) gather(ctx context.Context, first func(context.Context) error, others map[string]func(context.Context) error) (missing map[string]bool, err error) {
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error { return q.p.a.caught(gctx, func() error { return first(gctx) }) })
	failed := make(chan string, len(others))
	for name, f := range others {
		g.Go(func() error {
			if err := q.p.a.caught(gctx, func() error { return f(gctx) }); err != nil {
				failed <- name
			}
			return nil
		})
	}
	err = g.Wait()
	close(failed)
	missing = map[string]bool{}
	for name := range failed {
		missing[name] = true
	}
	return missing, err
}

// listPart is what is read beside a list: about its entries.
type listPart struct {
	name api.ListMissing
	read func(context.Context) error
}

// beside runs first, and the parts one after the other beside it, so that each finds a place at once: a request has two. Where it has one,
// first may keep that for long, and comes last. missing is what couldn't be read, or not in about the time after which a list is slow.
func (q *promAsk) beside(ctx context.Context, first func(context.Context), parts []listPart) (missing []api.ListMissing) {
	rest := func() {
		ctx, cancel := context.WithTimeout(ctx, q.p.lists.slow*11/10)
		defer cancel()
		for _, p := range parts {
			if q.p.a.caught(ctx, func() error { return p.read(ctx) }) != nil {
				missing = append(missing, p.name)
			}
		}
	}
	if cap(q.t.ch) == 1 {
		rest()
		first(ctx)
		return missing
	}
	var wg sync.WaitGroup
	wg.Go(rest)
	first(ctx)
	wg.Wait()
	return missing
}

func (q *promAsk) startMetrics(ctx context.Context) (any, bool, error) {
	var names *textList
	var at time.Time
	var about map[string]pulsusdb.MetricMetadata
	var counts map[string]int64
	var ofTypes, ofCounts apart
	var uses *boardUses
	missing, err := q.gather(ctx, func(ctx context.Context) (err error) {
		names, at, err = q.names(ctx, "")
		return err
	}, map[string]func(context.Context) error{
		"types":  func(ctx context.Context) (err error) { about, ofTypes, err = q.metadata(ctx); return err },
		"series": func(ctx context.Context) (err error) { counts, ofCounts, err = q.seriesCounts(ctx); return err },
		"uses":   func(ctx context.Context) (err error) { uses, err = q.uses(ctx); return err },
	})
	if err != nil {
		return nil, false, err
	}
	var of parts
	of.add(names.apart(), ofTypes, ofCounts)
	types := typesOf(about)
	out := api.PromStartMetrics{Metrics: make([]api.PromStartMetric, len(names.texts)), Missing: []api.PromStartMetricsMissing{},
		AsOf: at.UnixMilli(), Completeness: partly(names.cut || of.partial, of.said.said...)}
	for i, n := range names.texts {
		m := api.PromStartMetric{Name: n, Type: api.PromStartMetricType(types.of(n))}
		if x, ok := about[promplan.FamilyOf(n, types.said)]; ok {
			m.Help, m.Unit = x.Help, x.Unit
		}
		if c, ok := counts[n]; ok {
			m.Series = &c
		}
		if uses != nil {
			m.Uses = uses.metrics[n]
		}
		out.Metrics[i] = m
	}
	slices.SortStableFunc(out.Metrics, func(a, b api.PromStartMetric) int { return cmp.Compare(b.Uses, a.Uses) })
	for _, x := range []api.PromStartMetricsMissing{api.PromStartMetricsMissingTypes, api.PromStartMetricsMissingSeries, api.PromStartMetricsMissingUses} {
		if missing[string(x)] {
			out.Missing = append(out.Missing, x)
		}
	}
	return out, len(missing) > 0 || of.partial, nil
}

func (q *promAsk) startLabels(ctx context.Context) (any, bool, error) {
	var names *textList
	var at time.Time
	var sampled *labelSample
	var ofSample apart
	var uses *boardUses
	missing, err := q.gather(ctx, func(ctx context.Context) (err error) {
		names, at, err = q.labelNames(ctx)
		return err
	}, map[string]func(context.Context) error{
		"sample": func(ctx context.Context) (err error) { sampled, ofSample, err = q.sample(ctx); return err },
		"uses":   func(ctx context.Context) (err error) { uses, err = q.uses(ctx); return err },
	})
	if err != nil {
		return nil, false, err
	}
	var of parts
	of.add(names.apart(), ofSample)
	out := api.PromStartLabels{Labels: make([]api.PromStartLabel, len(names.texts)), Missing: []api.PromStartLabelsMissing{},
		AsOf: at.UnixMilli(), Completeness: partly(names.cut || of.partial, of.said.said...)}
	if sampled != nil {
		out.Sampled = sampled.metrics
	}
	for i, n := range names.texts {
		l := api.PromStartLabel{Name: n}
		if uses != nil {
			l.Uses = uses.labels[n]
		}
		if sampled != nil {
			l.Metrics = sampled.having[n]
		}
		out.Labels[i] = l
	}
	slices.SortStableFunc(out.Labels, func(a, b api.PromStartLabel) int {
		return cmp.Or(cmp.Compare(b.Uses, a.Uses), cmp.Compare(b.Metrics, a.Metrics))
	})
	for _, x := range []api.PromStartLabelsMissing{api.PromStartLabelsMissingSample, api.PromStartLabelsMissingUses} {
		if missing[string(x)] {
			out.Missing = append(out.Missing, x)
		}
	}
	return out, len(missing) > 0 || of.partial, nil
}

// aboutMetrics is what the metadata says of each metric.
type aboutMetrics struct {
	of    map[string]pulsusdb.MetricMetadata
	apart apart
	cut   bool // there is more, for whatever reason
}

// seriesOfMetrics is how many series each metric has now.
type seriesOfMetrics struct {
	of    map[string]int64
	apart apart
}

// metadata is the first entry of each metric, its help shortened.
func (q *promAsk) metadata(ctx context.Context) (map[string]pulsusdb.MetricMetadata, apart, error) {
	v, _, err := q.once(ctx, key(q.rc, aboutKey), promListAge, true, func(ctx context.Context) (found, error) {
		r, err := q.p.a.q.d.PulsusDB.Metadata(ctx, q.rc, pulsusdb.MetadataQuery{Limit: maxLimit})
		if err != nil {
			return found{}, err
		}
		out, size := make(map[string]pulsusdb.MetricMetadata, len(r.Metrics)), 0
		for n, list := range r.Metrics {
			if len(list) == 0 {
				continue
			}
			m := list[0]
			if len(m.Help) > helpBytes {
				end := helpBytes
				for !utf8.RuneStart(m.Help[end]) {
					end--
				}
				m.Help = strings.Clone(m.Help[:end])
			}
			if len(m.Unit) > promplan.MaxLabelBytes {
				m.Unit = ""
			}
			out[n] = m
			size += len(n) + len(m.Type) + len(m.Help) + len(m.Unit) + 4*keptPerText
		}
		of := apartOf(r.Completeness, len(r.Metrics), maxLimit)
		return found{&aboutMetrics{out, of, r.Completeness.Truncated || of.is}, size, of.is}, nil
	})
	if err != nil {
		return nil, apart{}, err
	}
	x := v.(*aboutMetrics)
	return x.of, x.apart, nil
}

// listedTypes are the types of the page's lists. Sources call what they know nothing about a gauge, so an entry of that
// type without help and unit says nothing yet: the name decides first, by its family or its ending, and only a name that
// tells nothing either is the gauge of its entry. The planner of queries takes every entry as it is.
type listedTypes struct{ all, said promplan.MetricTypes }

func typesOf(about map[string]pulsusdb.MetricMetadata) listedTypes {
	types := listedTypes{make(promplan.MetricTypes, len(about)), make(promplan.MetricTypes, len(about))}
	for n, m := range about {
		k := promplan.MetricKind(m.Type)
		types.all[n] = k
		if k != promplan.MetricGauge || m.Help != "" || m.Unit != "" {
			types.said[n] = k
		}
	}
	return types
}

func (t listedTypes) of(name string) promplan.MetricKind {
	if k := promplan.KindOrGuess(name, t.said); k != promplan.MetricUnknown {
		return k
	}
	return promplan.KindOf(name, t.all)
}

func (q *promAsk) seriesCounts(ctx context.Context) (map[string]int64, apart, error) {
	v, _, err := q.once(ctx, key(q.rc, countsKey), promListAge, true, func(ctx context.Context) (found, error) {
		r, err := q.p.a.q.d.PulsusDB.SeriesCounts(ctx, q.rc)
		if err != nil {
			return found{}, err
		}
		out, size := make(map[string]int64, len(r.Metrics)), 0
		for _, m := range r.Metrics {
			out[m.Name] = m.Series
			size += len(m.Name) + 2*keptPerText
		}
		of := apartOf(r.Completeness, len(r.Metrics), pulsusdb.MaxMetricCounts)
		return found{&seriesOfMetrics{out, of}, size, of.is}, nil
	})
	if err != nil {
		return nil, apart{}, err
	}
	x := v.(*seriesOfMetrics)
	return x.of, x.apart, nil
}

// labelSample is how many of some metrics have each label.
type labelSample struct {
	metrics int
	having  map[string]int
	apart   apart
}

// sample reads the series of small metrics, evenly over the names: which labels are common is a question that the source
// has no cheap answer to.
func (q *promAsk) sample(ctx context.Context) (*labelSample, apart, error) {
	names, _, err := q.names(ctx, "")
	if err != nil {
		return nil, apart{}, err
	}
	counts, ofCounts, err := q.seriesCounts(ctx)
	if err != nil {
		return nil, apart{}, err
	}
	var of parts // chosen from a part of the names or numbers it isn't the sample either that it should be
	of.add(names.apart(), ofCounts)
	var small []string
	for _, n := range names.texts {
		if c := counts[n]; c > 0 && c <= sampleSeries && pulsusdb.CheckReserved("match", n) == nil {
			small = append(small, n)
		}
	}
	if len(small) == 0 {
		return &labelSample{}, apart{of.partial, of.said.said}, nil
	}
	n := min(len(small), sampleMetrics)
	match := q.match("", sampleMetrics*sampleSeries)
	for i := range n {
		match.Match = append(match.Match, q.m.Selector(nameLabel, promplan.Matcher{Label: nameLabel, Op: "=", Value: small[i*len(small)/n]}))
	}
	v, _, err := q.once(ctx, q.key("sample", strconv.Itoa(n)), promListAge, true, func(ctx context.Context) (found, error) {
		r, err := q.p.a.q.d.PulsusDB.Series(ctx, q.rc, match)
		if err != nil {
			return found{}, err
		}
		type has struct{ metric, label string }
		seen, out := map[has]bool{}, &labelSample{metrics: n, having: map[string]int{}}
		for _, ls := range r.Series {
			metric := ""
			for _, l := range ls {
				if l.Name == nameLabel {
					metric = l.Value
				}
			}
			for _, l := range ls {
				if x := (has{metric, l.Name}); !seen[x] {
					seen[x] = true
					out.having[l.Name]++
				}
			}
		}
		size := 0
		for l := range out.having {
			size += len(l) + 2*keptPerText
		}
		out.apart = apartOf(r.Completeness, len(r.Series), match.Limit)
		return found{out, size, out.apart.is}, nil
	})
	if err != nil {
		return nil, apart{}, err
	}
	x := v.(*labelSample)
	of.add(x.apart)
	return x, apart{of.partial, of.said.said}, nil
}

// boardUses is how many queries of the shared boards name each metric, label and value. It holds names that nobody has to
// hide: every member may open a shared board.
type boardUses struct {
	metrics, labels map[string]int64
	values          map[promplan.LabelValue]int64
	histograms      map[string]int64 // by the name without _bucket, _count and _sum: a query that names two of them counts once
}

func (q *promAsk) uses(ctx context.Context) (*boardUses, error) {
	d := q.p.a.q.d
	if d.BoardQueries == nil {
		return nil, pulsusdb.NewError(pulsusdb.KindConfig)
	}
	v, _, err := q.once(ctx, key(q.rc, "prom uses"), promListAge, false, func(ctx context.Context) (found, error) {
		qs, err := d.BoardQueries(ctx, q.rc.Tenant.Org)
		if err != nil {
			if ctx.Err() == nil {
				d.Logger.WarnContext(ctx, "prom_board_queries", "error", err.Error())
			}
			return found{}, err
		}
		out, size := usesOf(ctx, qs)
		return found{out, size, false}, ctx.Err()
	})
	if err != nil {
		return nil, err
	}
	return v.(*boardUses), nil
}

func usesOf(ctx context.Context, qs []core.BoardQuery) (*boardUses, int) {
	out, size := &boardUses{map[string]int64{}, map[string]int64{}, map[promplan.LabelValue]int64{}, map[string]int64{}}, 0
	count := func(m map[string]int64, names []string, uses int64) {
		for _, n := range names {
			if len(n) > promplan.MaxLabelBytes {
				continue
			}
			if m[n] == 0 {
				size += len(n) + 2*keptPerText
			}
			m[n] += uses
		}
	}
	for _, x := range qs {
		if ctx.Err() != nil {
			break
		}
		metrics, labels, values := promplan.Uses(x.Text)
		for _, v := range values {
			if len(v.Label) > promplan.MaxLabelBytes || len(v.Value) > promplan.MaxLabelBytes || pulsusdb.CheckReserved("", v.Value) != nil {
				continue
			}
			if out.values[v] == 0 {
				size += len(v.Label) + len(v.Value) + 3*keptPerText
			}
			out.values[v] += x.Uses
		}
		count(out.metrics, metrics, x.Uses)
		count(out.labels, labels, x.Uses)
		for i, n := range metrics {
			metrics[i], _ = histogramBase(n)
		}
		slices.Sort(metrics)
		count(out.histograms, slices.Compact(metrics), x.Uses)
	}
	return out, size
}
