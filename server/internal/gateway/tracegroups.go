package gateway

import (
	"cmp"
	"context"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
)

// The list at the left of the find page (T07-039): how many steps each value has, how many of them failed and how long they took, now
// and the same length of time a day before. All steps are counted, none is a sample.

const (
	groupRows   = 500
	groupPoints = 48
)

type groupsRequest struct {
	traceListCommon
	By     []attributeIn `json:"by"`
	Usual  bool          `json:"usual"`
	Points *int          `json:"points"`
}

// groupsAsked is what a request asks for beside the steps.
type groupsAsked struct {
	by     []traceplan.Attribute
	usual  bool
	points int
}

// serveGroups is POST /api/dash/v1/traces/groups.
func (a *analysisRoutes) serveGroups(w http.ResponseWriter, r *http.Request) {
	var req groupsRequest
	var g groupsAsked
	q, ok := a.readTraces(w, r, &req, &req.traceListCommon, func(listWindow) (e *reqError) {
		if len(req.By) < 1 || len(req.By) > 3 {
			return fieldError("/by", "field.range", "by must have 1 to 3 attributes")
		}
		for i, in := range req.By {
			at, e := in.read("/by/"+strconv.Itoa(i), false)
			if e != nil {
				return e
			}
			if slices.Contains(g.by, at) {
				return fieldError("/by/"+strconv.Itoa(i), "field.unique", "an attribute stands twice in by")
			}
			g.by = append(g.by, at)
		}
		g.usual = req.Usual
		g.points, e = intIn("points", req.Points, 0, groupPoints, 0)
		return e
	})
	if !ok {
		return
	}
	if pe := q.steps.Countable(); pe != nil {
		writeReqError(w, tracePlanError(pe))
		return
	}
	v, err := a.runWithin(r.Context(), q.within, key(q.rc, "groups", q.steps.Then("").Query, q.key(), traceplan.Texts(g.by), strconv.FormatBool(g.usual), strconv.Itoa(g.points)),
		func(ctx context.Context) (any, error) { return a.groupsOf(ctx, a.turns(q.rc), q, g) })
	if err != nil {
		a.failTraces(w, r, err)
		return
	}
	out := v.(api.TraceGroupsResponse)
	a.done(r, "traces_groups", q.rc, "rows", len(out.Rows))
	answerJSON(w, out)
}

// groupKey tells groups apart: the values of up to three attributes with their types.
type groupKey [3]pulsusdb.TraceValue

type groupNumbers struct {
	count, failed int64
	p50, p95      *int64
}

// groupsRead is what was read for one stretch of time.
type groupsRead struct {
	counts, quantiles []pulsusdb.TraceNumber
	comps             [2]pulsusdb.Completeness
}

// stopped: one of the two counts isn't of all steps.
func (r *groupsRead) stopped() bool { return r.comps[0].Stopped || r.comps[1].Stopped }

var statusAttribute = traceplan.Attribute{Key: "status"}

// readGroups are the two reads for one stretch of time: the counts by the values and the status, which tells those that failed, and the
// percentiles. asked are the steps with a stage behind them.
func (a *analysisRoutes) readGroups(q tracesAsked, asked func(stages string) traceplan.Asked, by []traceplan.Attribute, from, to int64, into *groupsRead) []func(context.Context) error {
	counted := by
	if !slices.Contains(by, statusAttribute) {
		counted = append(slices.Clone(by), statusAttribute)
	}
	return []func(context.Context) error{
		func(ctx context.Context) (err error) {
			into.counts, into.comps[0], err = a.numbers(ctx, q, asked("| count_over_time() by ("+traceplan.Texts(counted)+")"), from, to)
			return err
		},
		func(ctx context.Context) (err error) {
			into.quantiles, into.comps[1], err = a.numbers(ctx, q, asked("| quantile_over_time(duration, .5, .95) by ("+traceplan.Texts(by)+")"), from, to)
			return err
		},
	}
}

func (a *analysisRoutes) groupsOf(ctx context.Context, t *turns, q tracesAsked, g groupsAsked) (out api.TraceGroupsResponse, err error) {
	var now, before groupsRead
	if err := a.all(ctx, t, a.readGroups(q, q.steps.Then, g.by, q.from, q.to, &now)...); err != nil {
		return out, err
	}
	s := newLeftOut(now.comps[0], now.comps[1])
	var more []func(context.Context) error
	hasUsual := g.usual && q.from >= dayMs && !now.stopped() // beside a part of now the day before would look like a fall
	if hasUsual {
		more = a.readGroups(q, q.steps.Then, g.by, q.from-dayMs, q.to-dayMs, &before)
	}
	var lines []*pulsusdb.TraceSeries
	points := 0 // of each line
	var ofLines pulsusdb.Completeness
	if g.points > 0 && len(now.counts) > 0 {
		more = append(more, func(ctx context.Context) (err error) {
			lines, points, ofLines, err = a.groupLines(ctx, q, g)
			return err
		})
	}
	failed, err := a.some(ctx, t, len(more), func(ctx context.Context, i int) error { return more[i](ctx) })
	if err != nil {
		return out, err
	}
	if g.usual && now.stopped() {
		s.missing("the count stopped early, so it isn't compared with the day before")
	}
	if hasUsual {
		switch n, _ := counting(failed[:2]); {
		case n > 0:
			hasUsual = false
			s.missing("the day before couldn't be read in time, so nothing is compared with it")
		case before.stopped(): // a part of it would look like growth
			hasUsual = false
			s.missing("the count of the day before stopped early, so nothing is compared with it")
		default:
			s.merge(before.comps[:]...)
		}
	}
	if g.points > 0 && len(now.counts) > 0 {
		switch {
		case failed[len(failed)-1] != nil:
			s.missing("the small lines couldn't be read in time")
		case ofLines.Stopped: // a part of them would look like a fall, or like no steps at all
			lines, points = nil, 0
			s.missing("the count for the small lines stopped early, so they are left out")
		default:
			s.merge(ofLines)
		}
	}

	names := namesOf(g.by, now.counts, before.counts)
	rows, err := names.groups(now)
	if err != nil {
		return out, err
	}
	usual := map[groupKey]*groupNumbers{}
	if hasUsual {
		if usual, err = names.groups(before); err != nil {
			return out, err
		}
	}
	each := map[groupKey][]float32{}
	for _, l := range lines {
		k, err := names.keyOf(seriesLabel(l))
		if err != nil {
			return out, err
		}
		line := make([]float32, len(l.Values))
		for i, v := range l.Values {
			line[i] = float32(v)
		}
		each[k] = line
	}
	keys := make([]groupKey, 0, len(rows))
	for k := range rows {
		keys = append(keys, k)
	}
	slices.SortFunc(keys, func(x, y groupKey) int { return cmp.Or(cmp.Compare(rows[y].count, rows[x].count), x.compare(y)) })
	if len(keys) > groupRows {
		s.missing("only the 500 groups with the most steps are here, of " + strconv.Itoa(len(keys)))
		keys = keys[:groupRows]
	}
	if names.unsure() {
		s.info(nilsTaken)
	}
	out.Rows = make([]api.TraceGroup, len(keys))
	for i, k := range keys {
		n := rows[k]
		row := api.TraceGroup{Values: make([]*api.TraceValueOrNone, len(g.by)), Count: n.count, Failed: n.failed, P50Ns: n.p50, P95Ns: n.p95}
		for j := range g.by {
			row.Values[j] = toAPIValue(k[j])
		}
		if u := usual[k]; u != nil {
			row.Usual = &api.TraceGroupNumbers{Count: u.count, Failed: u.failed, P50Ns: u.p50, P95Ns: u.p95}
		}
		if points > 0 {
			line := each[k]
			if line == nil {
				line = make([]float32, points)
			}
			row.Line = &line
		}
		out.Rows[i] = row
	}
	out.Stopped = now.comps[0].Stopped || now.comps[1].Stopped
	out.Completeness = toAPI(s.c)
	return out, nil
}

func (k groupKey) compare(o groupKey) int {
	for i := range k {
		if c := cmp.Or(cmp.Compare(k[i].Type, o[i].Type), cmp.Compare(k[i].Value, o[i].Value)); c != 0 {
			return c
		}
	}
	return 0
}

// groupLines counts the steps of each group in equal slices of the time: whole steps of the source's grid within it, so that no
// slice has steps from outside.
func (a *analysisRoutes) groupLines(ctx context.Context, q tracesAsked, g groupsAsked) (lines []*pulsusdb.TraceSeries, points int, comp pulsusdb.Completeness, err error) {
	step := max(1000, int64(math.Ceil(float64(q.to-q.from)/float64(g.points)/1000))*1000)
	// The number at t is about the slice that ends there.
	first, last := (q.from+step-1)/step*step+step, q.to/step*step
	if first > last {
		return nil, 0, pulsusdb.Completeness{}, nil
	}
	asked := q.steps.Then("| count_over_time() by (" + traceplan.Texts(g.by) + ")")
	if traceplan.EncodedTooLong(asked.Query) {
		return nil, 0, pulsusdb.Completeness{}, errTooLongAsked
	}
	lines, comp, err = a.q.d.PulsusDB.TraceMetricsRange(ctx, q.rc, pulsusdb.TraceMetricsQuery{Query: asked.Query, Grid: pulsusdb.Grid{Start: first, End: last, Step: step}})
	return lines, int((last-first)/step) + 1, comp, err
}

// groupNames reads the labels of groups. An attribute that steps lack has no label; but for some the source writes the text
// "nil" instead (asked on 2026-12-31). Where it leaves labels of an attribute out as well, that text is a value.
type groupNames struct {
	by   []traceplan.Attribute
	nils [3]bool // the text "nil" stands for none
}

func namesOf(by []traceplan.Attribute, reads ...[]pulsusdb.TraceNumber) *groupNames {
	n := &groupNames{by: by}
	for i, at := range by {
		if at.Scope == "" {
			continue
		}
		missing, said := false, false
		for _, r := range reads {
			for j := range r {
				v, ok := r[j].Label(at.Named)
				missing, said = missing || !ok, said || v == saidNone
			}
		}
		n.nils[i] = said && !missing
	}
	return n
}

const nilsTaken = "for some attributes the source answers the text nil for steps without them; they are taken as such, and so would steps be that have this text"

// saidNone is what the source writes for some attributes that a step lacks.
var saidNone = pulsusdb.TraceValue{Type: "string", Value: "nil"}

func (n *groupNames) unsure() bool { return slices.Contains(n.nils[:], true) }

// keyOf is the group that has these labels. One with a label that isn't asked for isn't understood, and then nothing is said of it.
func (n *groupNames) keyOf(labels []pulsusdb.TraceLabel) (k groupKey, err error) {
	labels = slices.DeleteFunc(slices.Clone(labels), func(l pulsusdb.TraceLabel) bool { return l.Key == "__name__" }) // of a group without any
	known := 0
	for i, at := range n.by {
		for _, l := range labels {
			if at.Named(l.Key) {
				known++
				if !n.nils[i] || l.TraceValue != saidNone {
					k[i] = l.TraceValue
				}
				break
			}
		}
	}
	if known != len(labels) {
		return k, pulsusdb.NewError(pulsusdb.KindProtocol)
	}
	return k, nil
}

// groups puts the numbers of a stretch of time together.
func (n *groupNames) groups(r groupsRead) (map[groupKey]*groupNumbers, error) {
	out := map[groupKey]*groupNumbers{}
	byStatus := slices.Contains(n.by, statusAttribute)
	for _, x := range r.counts {
		status, _ := x.Label(statusAttribute.Named)
		labels := x.Labels
		if !byStatus {
			labels = slices.DeleteFunc(slices.Clone(labels), func(l pulsusdb.TraceLabel) bool { return statusAttribute.Named(l.Key) })
		}
		k, err := n.keyOf(labels)
		if err != nil {
			return nil, err
		}
		if out[k] == nil {
			out[k] = &groupNumbers{}
		}
		count := int64(math.Round(x.Value))
		out[k].count += count
		if status.Value == pulsusdb.StatusWord(pulsusdb.StatusFailed) {
			out[k].failed += count
		}
	}
	for _, x := range r.quantiles {
		var at string
		labels := slices.DeleteFunc(slices.Clone(x.Labels), func(l pulsusdb.TraceLabel) bool {
			if l.Key == "p" {
				at = l.Value
			}
			return l.Key == "p"
		})
		k, err := n.keyOf(labels)
		if err != nil {
			return nil, err
		}
		if out[k] == nil || !x.Has { // a step that came between the two reads
			continue
		}
		ns := int64(math.Round(x.Value * 1e9))
		switch strings.TrimPrefix(at, "0") {
		case ".5":
			out[k].p50 = &ns
		case ".95":
			out[k].p95 = &ns
		default:
			return nil, pulsusdb.NewError(pulsusdb.KindProtocol)
		}
	}
	return out, nil
}

func seriesLabel(s *pulsusdb.TraceSeries) []pulsusdb.TraceLabel {
	out := make([]pulsusdb.TraceLabel, len(s.Labels))
	for i, l := range s.Labels {
		out[i] = pulsusdb.TraceLabel{Key: l.Name, TraceValue: pulsusdb.TraceValue{Type: s.Types[i], Value: l.Value}}
	}
	return out
}
