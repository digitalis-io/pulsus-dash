package tracegen

import (
	"cmp"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"time"
)

// maxPoints is the most points of a line, and maxCells of all lines together, so that no question takes much memory.
const (
	maxPoints = 11_000
	maxCells  = 500_000
)

var (
	errNoMetrics = errors.New("type mismatch: a metrics query requires a metrics function stage (rate, count_over_time, a *_over_time aggregation, or compare())")
	errPoints    = errors.New("the answer has too many points, over 11000 a line or 500000 in all; ask for a longer step")
	errTooMany   = errors.New("the query has more than 1000 series")
)

// maxSeries is the source's most series of an answer.
const maxSeries = 1000

// series is one line of numbers while it is counted: what was measured in each slice.
type series struct {
	labels []object
	key    string
	slices [][]float64
}

// grid is the source's: whole steps, from the one that holds the beginning to the one that holds the end. The number
// at t is about (t - step, t].
type grid struct{ first, step, n int64 }

func (a ask) grid() grid {
	if a.whole {
		return grid{a.to, a.to - a.from, 1}
	}
	first := a.from / a.step
	last := (a.to + a.step - 1) / a.step
	return grid{first * a.step, a.step, last - first + 1}
}

func (g grid) at(t int64) int64 { return (t - g.first + g.step - 1) / g.step }

// numbers answers one number a group: over [from, to) as a whole, and nothing beside it (asked on 2026-12-31).
func numbers(a ask) (any, error) {
	if a.whole = true; a.to <= a.from {
		return nil, fmt.Errorf("start is not before end")
	}
	made, err := metrics(a)
	if err != nil {
		return nil, err
	}
	out := made.(object)
	for _, s := range out["series"].([]object) {
		if v, ok := s["samples"].([]object)[0]["value"]; ok {
			s["value"] = v
		}
		delete(s, "samples")
	}
	return out, nil
}

func metrics(a ask) (any, error) {
	switch a.q.fn {
	case "":
		return nil, errNoMetrics
	case "compare":
		return a.compare()
	}
	g := a.grid()
	if g.n > maxPoints {
		return nil, errPoints
	}
	all := map[string]*series{}
	line := func(labels []object, key string) *series {
		s := all[key]
		if s == nil {
			s = &series{labels: labels, key: key, slices: make([][]float64, g.n)}
			all[key] = s
		}
		return s
	}
	first, last := g.first-g.step+1, g.first+(g.n-1)*g.step+1
	if a.whole {
		first, last = a.from, a.to
	}
	for steps := range a.traces(first, last) {
		for _, s := range steps {
			i := g.at(s.Start)
			if a.whole {
				i = 0
			}
			if a.whole && (s.Start < a.from || s.Start >= a.to) || i < 0 || i >= g.n || !a.q.sets[0](s) {
				continue
			}
			v := 1.0
			if a.q.of != (field{}) {
				var ok bool
				if v, ok = number(a.q.of.of(s)); !ok {
					continue
				}
				if _, isTime := a.q.of.of(s).(time.Duration); isTime {
					v /= 1e9
				}
			}
			labels, key := a.group(s)
			if a.q.fn == "histogram_over_time" { // doublings of a nanosecond
				b := math.Exp2(math.Ceil(math.Log2(max(1, v*1e9)))) / 1e9
				labels = append(labels, object{"key": "__bucket", "value": anyValue(b)})
				key, v = key+text(b), 1
			}
			l := line(labels, key)
			l.slices[i] = append(l.slices[i], v)
		}
		if len(all) > maxSeries {
			return nil, errTooMany
		}
		if int64(len(all))*g.n > maxCells {
			return nil, errPoints
		}
	}
	if len(all) == 0 && len(a.q.by) == 0 && a.q.fn != "histogram_over_time" {
		line(nil, "")
	}
	return object{"series": a.lines(g, all), "metrics": jobsDone()}, nil
}

// saidNil are attributes that the source has a place of its own for. When a step lacks one, its label isn't left out but the
// text "nil" (asked on 2026-12-31).
var saidNil = []string{"http.request.method", "http.response.status_code"}

// group is the labels of the line a step belongs to. The label of an attribute that it doesn't have is left out, as
// the source does (asked on 2026-12-31), so labels are read by their keys and never by their places.
func (a ask) group(s *step) ([]object, string) {
	var labels []object
	key := ""
	for i, f := range a.q.by {
		v := f.of(s)
		if v == nil && slices.Contains(saidNil, f.key) {
			v = "nil"
		}
		if v == nil {
			continue
		}
		labels = append(labels, object{"key": f.String(), "value": plainValue(v)})
		key += strconv.Itoa(i) + text(v) + "\x00"
	}
	return labels, key
}

// lines are the series of an answer, by their labels, or those that topk and bottomk leave.
func (a ask) lines(g grid, all map[string]*series) []object {
	sorted := make([]*series, 0, len(all))
	for _, s := range all {
		sorted = append(sorted, s)
	}
	slices.SortFunc(sorted, func(x, y *series) int { return cmp.Compare(x.key, y.key) })
	// Each quantile is a line of its own, also for topk and bottomk.
	type line struct {
		*series
		p     float64
		total float64
	}
	var picked []line
	qs := a.q.qs
	if len(qs) == 0 {
		qs = []float64{0}
	}
	for _, s := range sorted {
		for _, p := range qs {
			picked = append(picked, line{s, p, a.total(s, p)})
		}
	}
	if n := a.q.top; n != 0 {
		slices.SortStableFunc(picked, func(x, y line) int {
			if n < 0 {
				x, y = y, x
			}
			return cmp.Compare(y.total, x.total)
		})
		picked = picked[:min(len(picked), max(n, -n))]
	}
	out := []object{}
	for _, l := range picked {
		samples := []object{}
		for i, v := range l.slices {
			o := object{"timestampMs": strconv.FormatInt((g.first+int64(i)*g.step)/ms, 10)}
			if n := a.number(v, l.p); n != 0 {
				o["value"] = n
			}
			samples = append(samples, o)
		}
		labels := slices.Clone(l.labels)
		if len(a.q.qs) > 0 {
			labels = append(labels, object{"key": "p", "value": anyValue(l.p)})
		}
		if len(labels) == 0 {
			labels = []object{{"key": "__name__", "value": anyValue(a.q.fn)}}
		}
		out = append(out, object{"labels": labels, "samples": samples})
	}
	return out
}

// number is what the function makes of a slice's measurements.
func (a ask) number(v []float64, p float64) float64 {
	if len(v) == 0 {
		return 0
	}
	sum := 0.0
	for _, x := range v {
		sum += x
	}
	switch a.q.fn {
	case "rate":
		return sum / (float64(a.step) / 1e9)
	case "avg_over_time":
		return sum / float64(len(v))
	case "min_over_time":
		return slices.Min(v)
	case "max_over_time":
		return slices.Max(v)
	case "quantile_over_time":
		w := slices.Sorted(slices.Values(v))
		return w[int(p*float64(len(w)-1))]
	}
	return sum // counts, sums, and the steps of a bucket
}

// compare counts, for each attribute, how many of the selected steps and of the others have each value. For each
// attribute it answers the most frequent values of both sides, and how many have the attribute at all.
func (a ask) compare() (any, error) {
	g := a.grid()
	if g.n > maxPoints {
		return nil, errPoints
	}
	type side struct {
		meta string
		key  field
		val  string
	}
	count := map[side]*series{}
	add := func(meta string, f field, v any, val string, i int64) {
		k := side{meta, f, val}
		s := count[k]
		if s == nil {
			s = &series{slices: make([][]float64, g.n), key: meta + "\x00" + f.String() + "\x00" + val,
				labels: []object{{"key": "__meta_type", "value": anyValue(meta)}, {"key": f.String(), "value": plainValue(v)}}}
			count[k] = s
		}
		if s.slices[i] == nil {
			s.slices[i] = []float64{0}
		}
		s.slices[i][0]++
	}
	for steps := range a.traces(a.from, a.to) {
		for _, s := range steps {
			i := g.at(s.Start)
			if a.whole {
				i = 0
			}
			if s.Start < a.from || s.Start >= a.to || i < 0 || i >= g.n || !a.q.sets[0](s) {
				continue
			}
			meta := "baseline"
			if t := a.q.selTo; a.q.sel(s) && (t == [2]int64{} || s.Start >= t[0] && s.Start < t[1]) {
				meta = "selection"
			}
			one := func(f field, v any) {
				add(meta, f, v, text(v), i)
				add(meta+"_total", f, "nil", "", i)
			}
			one(field{key: "name"}, s.Name)
			one(field{key: "kind"}, kindNames[s.Kind])
			one(field{key: "status"}, statusNames[s.Status])
			for _, at := range s.Res.Attrs {
				one(field{"resource", at.Key}, at.Value)
			}
			for _, at := range s.Attrs {
				one(field{"span", at.Key}, at.Value)
			}
			for _, key := range saidNil {
				if find(s.Attrs, key) == nil {
					one(field{"span", key}, "nil")
				}
			}
		}
		if int64(len(count))*g.n > maxCells {
			return nil, errPoints
		}
	}
	// Of each side and attribute the most frequent values.
	most := map[side][]*series{}
	for k, s := range count {
		of := side{meta: k.meta, key: k.key}
		most[of] = append(most[of], s)
	}
	kept := map[string]*series{}
	for _, l := range most {
		slices.SortFunc(l, func(x, y *series) int {
			return cmp.Or(cmp.Compare(a.total(y, 0), a.total(x, 0)), cmp.Compare(x.key, y.key))
		})
		for _, s := range l[:min(len(l), a.q.most)] {
			kept[s.key] = s
		}
	}
	return object{"series": a.lines(g, kept), "metrics": jobsDone()}, nil
}

// total is all of a line, by which topk and bottomk rank it; p is its quantile.
func (a ask) total(s *series, p float64) (n float64) {
	for _, v := range s.slices {
		n += a.number(v, p)
	}
	return n
}
