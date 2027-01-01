package gateway

import (
	"cmp"
	"context"
	"errors"
	"hash/maphash"
	"maps"
	"math"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// Which attribute tells the steps of a query's traces apart (T23-041): the rule of the page of one trace, over 200 traces. Which
// attributes there are is learnt from a few traces that are read whole; how their values change, from the steps of all.

const (
	splitTraces   = 200 // looked at
	splitIDs      = 50  // of one read
	splitTogether = 60  // attributes asked for in one read, so that its answer stays small
	splitRounds   = 2   // of reads for more attributes than fit in one, or two with one key
	splitItems    = 20
	splitsAge     = 10 * time.Minute
	splitsKept    = 64 // answers of a server, each at most 20 attributes of 1,024 bytes
	// splitSeen is the share of the steps of the whole traces that must have an attribute for it to be looked at in all.
	splitSeen = 0.5
	// splitSeenMost is how many attributes are held while the whole traces are read.
	splitSeenMost = 1_000
)

type splitsRequest struct {
	traceListCommon
	Traces *int `json:"traces"`
}

// serveSplits is POST /api/dash/v1/traces/splits.
func (a *analysisRoutes) serveSplits(w http.ResponseWriter, r *http.Request) {
	var req splitsRequest
	traces := splitTraces
	q, ok := a.readTraces(w, r, &req, &req.traceListCommon, func(listWindow) (e *reqError) {
		traces, e = intIn("traces", req.Traces, 1, splitTraces, splitTraces)
		return e
	})
	if !ok {
		return
	}
	// A page asks with "until now" again and again. What splits doesn't change so fast, so times of the same length that end within ten
	// minutes are one question. What was learnt from all traces also answers who asks for fewer, never the other way round.
	again := func(traces int) string {
		return key(q.rc, "splits", q.steps.Then("").Query, strconv.FormatInt(q.to-q.from, 10), strconv.Itoa(traces))
	}
	v, kept := a.splits.near(again(splitTraces), q.to)
	if !kept && traces < splitTraces {
		v, kept = a.splits.near(again(traces), q.to)
	}
	if !kept {
		var err error
		v, err = a.runWithin(r.Context(), q.within, a.splits.nearKey(again(traces), q.to/splitsAge.Milliseconds())+"\x00"+q.within.String(), func(ctx context.Context) (any, error) {
			out, all, err := a.splitsOf(ctx, a.turns(q.rc), q, traces)
			if err == nil && all {
				a.splits.putNear(again(traces), q.to, out)
			}
			return out, err
		})
		if err != nil {
			a.failTraces(w, r, err)
			return
		}
	}
	out := v.(api.TraceSplitsResponse)
	a.done(r, "traces_splits", q.rc, "traces", out.Traces, "attributes", len(out.Items), "kept", kept)
	answerJSON(w, out)
}

// splitsOf looks at the n most recent traces of q. all: there were traces, and nothing that may be otherwise
// when it is asked again was missing, so the answer may be kept.
func (a *analysisRoutes) splitsOf(ctx context.Context, t *turns, q tracesAsked, n int) (out api.TraceSplitsResponse, all bool, err error) {
	out.Items = []api.TraceSplit{}
	var found *pulsusdb.TraceSearchResult
	if err = t.read(ctx, func() (err error) {
		found, err = a.search(ctx, q, q.steps.Then(""), q.from, q.to, n)
		return err
	}); err != nil {
		return out, false, err
	}
	s := newLeftOut()
	s.merge(found.Completeness)
	if len(found.Traces) == 0 {
		out.Completeness = toAPI(s.c)
		return out, false, nil
	}
	rounds, unread, err := a.splitCandidates(ctx, t, q, found.Traces, (n*wholeTraces+splitTraces-1)/splitTraces)
	if err != nil {
		return out, false, err
	}
	ids := make([]string, len(found.Traces))
	for i, x := range found.Traces {
		ids[i] = x.TraceID
	}
	// Each round has its own count, made by several reads at once.
	type round struct {
		sync.Mutex
		as     []traceplan.Attribute
		counts *tracefacts.Splits
		names  *tracefacts.Splits
		traces int
		parts  int // of which not all steps were answered
		bad    int // steps that can't be used
	}
	each := make([]*round, len(rounds))
	type read struct {
		of  *round
		ids []string
	}
	var reads []read
	for i, as := range rounds {
		each[i] = &round{as: as, counts: tracefacts.NewSplits(len(as), tracefacts.MaxSplitValues), names: tracefacts.NewSplits(1, math.MaxInt)}
		for some := range slices.Chunk(ids, max(1, traceplan.IDsPerRead(as, splitIDs))) {
			reads = append(reads, read{each[i], some})
		}
	}
	seed := maphash.MakeSeed()
	comps := make([]pulsusdb.Completeness, len(reads))
	failed, err := a.some(ctx, t, len(reads), func(ctx context.Context, i int) (err error) {
		r := reads[i].of
		comps[i], err = a.stepsOf(ctx, q.rc, q.listWindow, reads[i].ids, r.as, func(x *pulsusdb.StepsOf) {
			r.Lock()
			defer r.Unlock()
			if r.bad += x.Unusable; len(x.Steps) == 0 {
				return
			}
			tree := tracefacts.NewTree(len(x.Steps), func(i int) *tracefacts.Step { return &x.Steps[i].Step })
			r.traces++
			if x.Matched > len(x.Steps)+x.Unusable {
				r.parts++
			}
			r.counts.Add(tree, func(k int, i int32) (string, bool) {
				v := x.Steps[tree.Order[i]].Values[k]
				return v.Value, v.Type == "string"
			})
			// There may be a name for each step: only a hash of each is held.
			r.names.Add(tree, func(_ int, i int32) (string, bool) {
				return strconv.FormatUint(maphash.String(seed, x.Steps[tree.Order[i]].Name), 36), true
			})
		})
		return err
	})
	if err != nil {
		return out, false, err
	}
	first := each[0]
	out.Traces = first.traces
	missed, why := counting(failed)
	if first.traces == 0 && why != nil {
		return out, false, why
	}
	// Two rounds have counted the same calls, so their scores can be put in one order.
	type choice struct {
		tracefacts.Split
		at traceplan.Attribute
	}
	var best []choice
	for _, r := range each {
		for _, x := range r.counts.Best(func(k int) string { return r.as[k].Text() }) {
			best = append(best, choice{x, r.as[x.At]})
		}
	}
	slices.SortStableFunc(best, func(x, y choice) int { return x.Compare(y.Split, x.at.Text(), y.at.Text()) })
	best = best[:min(len(best), splitItems-1)]
	name := choice{first.names.Of(0), traceplan.Attribute{Key: "name"}}
	if len(best) == 0 || best[0].Score <= 0 { // nothing changes more at calls to elsewhere than inside: the names tell more
		best = append([]choice{name}, best...)
	} else {
		best = append(best, name)
	}
	for _, x := range best {
		out.Items = append(out.Items, api.TraceSplit{Attribute: toAPIAttribute(x.at), Values: x.Values, Coverage: float32(x.Coverage), Score: float32(x.Score)})
	}
	s.merge(comps...)
	all = unread.all() && !s.c.Stopped && first.traces > 0
	if first.traces == 0 && first.bad == 0 && !s.c.Stopped {
		s.info(counted(len(ids), "trace wasn't found again", "traces weren't found again"))
	}
	if missed > 0 {
		all = false
		s.missing(counted(missed, "read of the steps failed or took too long, so fewer traces were looked at", "reads of the steps failed or took too long, so fewer traces were looked at"))
	}
	if first.parts > 0 {
		s.info(counted(first.parts, "trace has over 100 steps, of which 100 were looked at", "traces have over 100 steps each, of which 100 were looked at"))
	}
	s.unusable(first.bad)
	unread.say(s)
	out.Completeness = toAPI(s.c)
	return out, all, nil
}

// unreadSplits is what of the attributes wasn't looked at.
type unreadSplits struct {
	traces, wholes int // that were to be read whole; those of them that weren't
	large          int // of those, the ones that are too large, which they will be the next time as well
	attributes     int // for which there was no room
	reserved       int // that no query may name
}

// all: the same traces would tell no more another time.
func (u unreadSplits) all() bool { return u.wholes == u.large && u.wholes < u.traces }

func (u unreadSplits) say(s *leftOut) {
	switch {
	case u.wholes > 0 && u.wholes == u.traces:
		s.missing("no trace could be read whole in time, so it isn't known which attributes there are")
	case u.wholes > 0:
		s.info("which attributes there are was learnt from " + counted(u.traces-u.wholes, "trace", "traces") + "; " + strconv.Itoa(u.wholes) + " more couldn't be read whole in time, or are too large")
	}
	s.reserved(u.reserved)
	if u.attributes > 0 {
		s.missing(counted(u.attributes, "attribute wasn't looked at: there are too many", "attributes weren't looked at: there are too many"))
	}
}

// splitCandidates answers the attributes worth looking at in all traces, by rounds of reads: those with text on at least half of
// the steps of some whole traces, spread over all that were found, and not with too many values there already. There is always one
// round, if need be without an attribute.
func (a *analysisRoutes) splitCandidates(ctx context.Context, t *turns, q tracesAsked, found []pulsusdb.TraceSummary, wholes int) (rounds [][]traceplan.Attribute, unread unreadSplits, err error) {
	unread.traces = min(len(found), wholes)
	var mu sync.Mutex
	seen := attributeCount{of: map[traceplan.Attribute]*attributeSeen{}}
	within := 3 * a.wholeIn // for all of them, and never over half of what is left, so that there is enough for the rest
	if end, ok := ctx.Deadline(); ok {
		within = min(within, time.Until(end)/2)
	}
	wctx, cancel := context.WithTimeout(ctx, within)
	defer cancel()
	failed, err := a.some(wctx, t, unread.traces, func(ctx context.Context, i int) error {
		x := found[i*len(found)/unread.traces]
		tr, err := a.whole(ctx, q.rc, x.TraceID, x.StartNs)
		if err != nil {
			return err
		}
		mu.Lock()
		defer mu.Unlock()
		seen.add(tr)
		seen.forget()
		return nil
	})
	if err != nil {
		return nil, unread, err
	}
	unread.wholes, _ = counting(failed)
	for _, err := range failed {
		if errors.Is(err, errLargeTrace) {
			unread.large++
		}
	}
	rounds = [][]traceplan.Attribute{nil}
	for _, at := range seen.worth() {
		if !askable(at) {
			unread.reserved++
			continue
		}
		placed := false
		for i := 0; i < splitRounds && !placed; i++ {
			if i == len(rounds) {
				rounds = append(rounds, nil)
			}
			// The source answers attributes without their scopes, so two of one key can't be told apart in one read.
			more := append(slices.Clone(rounds[i]), at)
			if len(more) <= splitTogether && !slices.ContainsFunc(rounds[i], func(x traceplan.Attribute) bool { return x.Key == at.Key }) &&
				traceplan.IDsPerRead(more, splitIDs) == splitIDs {
				rounds[i], placed = more, true
			}
		}
		if !placed {
			unread.attributes++
		}
	}
	rounds = slices.DeleteFunc(rounds, func(as []traceplan.Attribute) bool { return as == nil })
	if len(rounds) == 0 {
		rounds = [][]traceplan.Attribute{nil}
	}
	return rounds, unread, nil
}

// attributeCount counts the attributes of steps in whole traces.
type attributeCount struct {
	steps int
	of    map[traceplan.Attribute]*attributeSeen
}

type attributeSeen struct {
	steps  int
	values map[string]struct{} // at most one more than can split
}

func (c *attributeCount) add(t *pulsusdb.Trace) {
	c.steps += t.Len()
	count := func(scope string, attrs []pulsusdb.TraceAttr, steps int) {
		for _, x := range attrs {
			if x.Type != 's' {
				continue
			}
			at := traceplan.Attribute{Scope: scope, Key: string(t.Key(x.Key))}
			s := c.of[at]
			if s == nil {
				if at.Key == "" || len(at.Key) > traceplan.MaxKeyBytes {
					continue
				}
				s = &attributeSeen{values: map[string]struct{}{}}
				c.of[at] = s
			}
			s.steps += steps
			if len(s.values) <= tracefacts.MaxSplitValues {
				s.values[string(t.Value(x.Value))] = struct{}{}
			}
		}
	}
	in := make([]int, t.Resources())
	var d pulsusdb.TraceDetail
	for i := range t.Len() {
		if r := t.Resource(i); r >= 0 {
			in[r]++
		}
		t.Detail(i, &d)
		count("span", d.Attrs, 1)
	}
	var attrs []pulsusdb.TraceAttr
	for r, n := range in {
		attrs = t.ResourceAttrs(int32(r), attrs[:0]) //nolint:gosec // few
		count("resource", attrs, n)
	}
}

// forget lets go of the rarest attributes when there are very many: the author of a trace may give each step keys of its own.
func (c *attributeCount) forget() {
	if len(c.of) <= splitSeenMost {
		return
	}
	all := slices.Collect(maps.Keys(c.of))
	slices.SortFunc(all, func(x, y traceplan.Attribute) int { return cmp.Compare(c.of[y].steps, c.of[x].steps) })
	for _, at := range all[splitSeenMost:] {
		delete(c.of, at)
	}
}

// worth are the attributes to look at, those with several values first, then the most frequent.
func (c *attributeCount) worth() []traceplan.Attribute {
	var out []traceplan.Attribute
	for at, s := range c.of {
		if len(s.values) <= tracefacts.MaxSplitValues && float64(s.steps) >= splitSeen*float64(c.steps) {
			out = append(out, at)
		}
	}
	one := func(at traceplan.Attribute) int { return min(1, max(0, 2-len(c.of[at].values))) }
	slices.SortFunc(out, func(x, y traceplan.Attribute) int {
		return cmp.Or(cmp.Compare(one(x), one(y)), cmp.Compare(c.of[y].steps, c.of[x].steps), cmp.Compare(x.Scope, y.Scope), cmp.Compare(x.Key, y.Key))
	})
	return out
}
