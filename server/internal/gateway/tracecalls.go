package gateway

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// Who calls whom among the requests of a query (SRF-087, ADR-0101): the calls are counted in a sample of traces, spread over the time. The
// numbers of the boxes are the source's own where it can count them. It counts steps, each by itself; so that is where every step of the
// requests meets the query's conditions. Else they are the sample's, beside a smaller sample of a day before.

const (
	callTraces  = 1000 // at most
	callIDs     = 100  // of one read
	callTimes   = 4    // stretches of time that the sample is spread over
	usualTraces = 200  // of a day before, when the source can't count
	usualTimes  = 2
	// callOutside is how many attributes are looked at that may name what records nothing.
	callOutside     = 8
	callOutsideWait = 5 * time.Second
	// A condition holds for all steps of the requests if it does in all but one in callOdd of those looked at: some steps come late.
	callOdd = 50
)

type callsRequest struct {
	traceListCommon
	Split   *attributeIn `json:"split"`
	Traces  *int         `json:"traces"`
	Outside *attributeIn `json:"outside"`
}

// callsAsked is what a request asks for beside the steps.
type callsAsked struct {
	split   traceplan.Attribute
	traces  int
	outside *traceplan.Attribute // to be tried first
}

// serveCalls is POST /api/dash/v1/traces/calls.
func (a *analysisRoutes) serveCalls(w http.ResponseWriter, r *http.Request) {
	var req callsRequest
	var c callsAsked
	q, ok := a.readTraces(w, r, &req, &req.traceListCommon, func(listWindow) (e *reqError) {
		if e = firstError(required("split", req.Split != nil), required("traces", req.Traces != nil)); e != nil {
			return e
		}
		if c.split, e = req.Split.read("/split", true); e != nil {
			return e
		}
		if c.traces, e = intIn("traces", req.Traces, 1, callTraces, 0); e != nil || req.Outside == nil {
			return e
		}
		at, e := req.Outside.read("/outside", true)
		if e == nil && at.Scope != "span" {
			e = fieldError("/outside/scope", "field.range", "only an attribute of a step can say what it calls")
		}
		if e == nil && at.Key == c.split.Key { // the source answers attributes without their scopes
			e = fieldError("/outside/key", "field.unique", "outside must have another key than split")
		}
		c.outside = &at
		return e
	})
	if !ok {
		return
	}
	if pe := q.steps.Countable(); pe != nil {
		writeReqError(w, tracePlanError(pe))
		return
	}
	outside := ""
	if c.outside != nil {
		outside = c.outside.Text()
	}
	v, err := a.runWithin(r.Context(), q.within, key(q.rc, "calls", q.steps.Then("").Query, q.key(), c.split.Text(), strconv.Itoa(c.traces), outside),
		func(ctx context.Context) (any, error) { return a.callsOf(ctx, a.turns(q.rc), q, c) })
	if err != nil {
		a.failTraces(w, r, err)
		return
	}
	out := v.(api.TraceCallsResponse)
	a.done(r, "traces_calls", q.rc, "traces", out.Traces, "boxes", len(out.Nodes), "calls", len(out.Calls))
	answerJSON(w, out)
}

// callsKnown is what was learnt about a query and stays so for a while.
type callsKnown struct {
	wide    bool                  // all steps of its requests meet its conditions
	outside []traceplan.Attribute // may name what records nothing
}

// askWith makes a text from stages.
type askWith func(stages string) traceplan.Asked

func (a *analysisRoutes) callsOf(ctx context.Context, t *turns, q tracesAsked, c callsAsked) (out api.TraceCallsResponse, err error) {
	s := newLeftOut()
	every, _ := q.steps.AllSteps()
	tookCalls := func(stages string) traceplan.Asked { return every.With(traceplan.TookCall, stages) }

	// What doesn't change so fast is asked once in ten minutes, as in splits.
	again := key(q.rc, "calls_known", q.steps.Then("").Query, strconv.FormatInt(q.to-q.from, 10), strconv.FormatInt(q.to/splitsAge.Milliseconds(), 10))
	var known callsKnown
	v, isKnown := a.callers.get(again)
	learnt := true
	switch {
	case isKnown:
		known = v.(callsKnown)
	case every.Any():
		known.wide = true
	default:
		if known.wide, learnt, err = a.holdsForAll(ctx, t, q, tookCalls); err != nil {
			return out, err
		}
	}

	// 1. The sample.
	from := askWith(q.steps.Then)
	if known.wide && !every.Any() {
		from = tookCalls
	}
	sample, missed, err := a.sampleTraces(ctx, t, q, from, q.from, q.to, c.traces, callTimes)
	if err != nil {
		return out, err
	}
	s.merge(sample.comp)
	if missed > 0 {
		s.missing(counted(missed, "part of the time couldn't be searched, so the sample is smaller", "parts of the time couldn't be searched, so the sample is smaller"))
	}
	if len(sample.ids) == 0 {
		out.Nodes, out.Calls, out.Completeness = []api.TraceCallNode{}, []api.TraceCall{}, toAPI(s.c)
		return out, nil
	}

	// 2. What names those that record nothing, and the source's own numbers.
	n := &callNumbers{by: []traceplan.Attribute{c.split}, seconds: float64(q.to-q.from) / 1000}
	var ofNames, ofCount pulsusdb.Completeness
	var reads []func(context.Context) error
	if !isKnown {
		reads = append(reads, func(ctx context.Context) (err error) {
			known.outside, ofNames, err = a.outsideNames(ctx, q, sample.ids)
			return err
		})
	}
	first := len(reads)
	if known.wide {
		reads = append(reads, a.readGroups(q, tookCalls, n.by, q.from, q.to, &n.now)...)
	} else {
		reads = append(reads, func(ctx context.Context) (err error) {
			n.found, ofCount, err = a.countOf(ctx, q)
			return err
		})
	}
	failed, err := a.some(ctx, t, len(reads), func(ctx context.Context, i int) error { return reads[i](ctx) })
	if err != nil {
		return out, err
	}
	s.merge(ofNames)
	switch m, _ := counting(failed[first:]); {
	case m > 0:
		s.missing("the source couldn't count the calls, so the numbers are those of the sample, and how many there are a second isn't known")
	case n.now.stopped() || ofCount.Stopped: // a part of it would look like few calls
		s.missing("the count of the calls stopped early, so the numbers are those of the sample, and how many there are a second isn't known")
	case known.wide:
		n.exact = true
		s.merge(n.now.comps[:]...)
	default:
		n.counted = true
		s.info("not all steps of these requests meet the query's conditions, so the source can't count them: the numbers are worked out from the sample")
	}
	if first > 0 && failed[0] != nil {
		s.info("what names those that record nothing couldn't be read in time")
		learnt = false
	}
	if learnt && !isKnown && !ofNames.Stopped && !sample.comp.Stopped {
		a.callers.put(again, known)
	}

	// 3. The steps of the sample, and the day before as the source counts it.
	names := slices.DeleteFunc(slices.Clone(known.outside), func(at traceplan.Attribute) bool {
		return at.Key == c.split.Key || c.outside != nil && at.Key == c.outside.Key
	})
	if c.outside != nil {
		names = append([]traceplan.Attribute{*c.outside}, names...)
	}
	count := newCallCount(c.split, names[:min(len(names), callOutside)], c.outside != nil)
	reads, ofSteps, err := a.callReads(q, q.listWindow, sample, count)
	if err != nil {
		return out, err
	}
	steps := len(reads)
	before := n.exact && q.from >= dayMs
	if before {
		reads = append(reads, a.readGroups(q, tookCalls, n.by, q.from-dayMs, q.to-dayMs, &n.before)...)
	}
	if failed, err = a.some(ctx, t, len(reads), func(ctx context.Context, i int) error { return reads[i](ctx) }); err != nil {
		return out, err
	}
	switch m, why := counting(failed[:steps]); {
	case m > 0 && count.traces == 0:
		return out, why
	case m > 0:
		s.missing(counted(m, "read of the steps failed or took too long, so fewer traces were looked at", "reads of the steps failed or took too long, so fewer traces were looked at"))
	}
	s.merge(ofSteps...)
	if m := len(sample.ids) - count.seen; m > 0 && !s.c.Truncated {
		s.info(counted(m, "trace wasn't found again", "traces weren't found again"))
	}
	const noDayBefore = "the day before couldn't be read in time or to its end, so nothing is compared with it"
	if before {
		switch m, _ := counting(failed[steps:]); {
		case m > 0:
			n.before = groupsRead{}
			s.missing(noDayBefore)
		case n.before.stopped():
			n.before = groupsRead{}
			s.missing("the count of the day before stopped early, so nothing is compared with it")
		default:
			s.merge(n.before.comps[:]...)
		}
	}

	// 4. The day before as a sample, when the numbers are those of one.
	if !n.exact && q.from >= dayMs {
		if n.usual, err = a.usualCalls(ctx, t, q, c.split); err != nil {
			return out, err
		}
		if n.usual == nil {
			s.missing(noDayBefore)
		}
	}
	if err := count.answer(n, &out, s); err != nil {
		return out, err
	}
	out.Completeness = toAPI(s.c)
	return out, nil
}

// tracesSample are traces with how many of their steps the query found.
type tracesSample struct {
	ids     []string
	matched map[string]int
	comp    pulsusdb.Completeness
}

// sampleTraces finds n traces that began in [from, to) ms, the most recent of each of some stretches of it. missed is how many of these
// couldn't be searched; when none could, that is an error.
func (a *analysisRoutes) sampleTraces(ctx context.Context, t *turns, q tracesAsked, asked askWith, from, to int64, n, stretches int) (out tracesSample, missed int, err error) {
	times := slicesEven(from, to, min(n, stretches))
	found := make([]*pulsusdb.TraceSearchResult, len(times))
	failed, err := a.some(ctx, t, len(times), func(ctx context.Context, i int) (err error) {
		found[i], err = a.search(ctx, q, asked(""), times[i].at, times[i].to, (n+len(times)-1)/len(times))
		return err
	})
	if err != nil {
		return out, 0, err
	}
	missed, why := counting(failed)
	if missed == len(times) {
		return out, missed, why
	}
	out.matched = map[string]int{}
	for _, r := range found {
		if r == nil {
			continue
		}
		out.comp = mergeCompleteness(out.comp, r.Completeness)
		for _, x := range r.Traces {
			if _, twice := out.matched[x.TraceID]; !twice && len(out.ids) < n {
				out.ids = append(out.ids, x.TraceID)
			}
			out.matched[x.TraceID] += x.Matched
		}
	}
	return out, missed, nil
}

// holdsForAll reports whether the conditions of a query are met by all steps that took a call, in all requests of which one is. Then the source
// can count the calls of its requests step by step, as with the region of a request or a filter of a board. It looks at 100 traces of the
// earliest quarter of the time that has some, since all their steps have come. sure is false when a read failed: then the numbers of a sample serve.
func (a *analysisRoutes) holdsForAll(ctx context.Context, t *turns, q tracesAsked, tookCalls askWith) (wide, sure bool, err error) {
	notNow := func(err error) (bool, bool, error) {
		if errors.Is(ctx.Err(), context.Canceled) {
			return false, false, err
		}
		return false, false, nil // the reads that follow say what is wrong, in the words of the query
	}
	for _, some := range slicesEven(q.from, q.to, callTimes) {
		sample, _, err := a.sampleTraces(ctx, t, q, tookCalls, some.at, some.to, callIDs, 1)
		if err != nil {
			return notNow(err)
		}
		if len(sample.ids) == 0 {
			continue
		}
		looked, odd := 0, 0
		ids := sample.ids[:min(len(sample.ids), traceplan.IDsPerRead(nil, callIDs))]
		if err := t.read(ctx, func() error {
			_, err := a.stepsOf(ctx, q.rc, listWindow{from: some.at, to: some.to}, ids, nil, func(x *pulsusdb.StepsOf) {
				if len(x.Steps) == 0 || x.Matched > len(x.Steps) {
					return
				}
				tree := tracefacts.NewTree(len(x.Steps), func(i int) *tracefacts.Step { return &x.Steps[i].Step })
				took := 0
				for i := range tree.Order {
					i := int32(i) //nolint:gosec // at most 100 steps
					if at := tree.Step(i).Start / 1e6; tree.Took(i) && at >= some.at && at < some.to {
						took++
					}
				}
				if looked++; sample.matched[x.ID] < took {
					odd++
				}
			})
			return err
		}); err != nil {
			return notNow(err)
		}
		return looked > 0 && odd*callOdd <= looked, true, nil
	}
	return false, true, nil
}

// callReads are the reads of the steps of a sample, which count counts, each when it has ended. comps are what they then say of themselves.
func (a *analysisRoutes) callReads(q tracesAsked, win listWindow, sample tracesSample, count *callCount) (reads []func(context.Context) error, comps []pulsusdb.Completeness, err error) {
	as := count.asked()
	per := traceplan.IDsPerRead(as, callIDs)
	if per == 0 {
		return nil, nil, errTooLongAsked
	}
	chunks := slices.Collect(slices.Chunk(sample.ids, per))
	comps = make([]pulsusdb.Completeness, len(chunks))
	for i, ids := range chunks {
		reads = append(reads, func(ctx context.Context) error {
			traces := make([]callTrace, 0, len(ids))
			comp, err := a.stepsOf(ctx, q.rc, win, ids, as, func(x *pulsusdb.StepsOf) { traces = append(traces, count.take(x, sample.matched[x.ID])) })
			if err != nil {
				return err
			}
			comps[i] = comp
			count.add(traces, comp.Stopped)
			return nil
		})
	}
	return reads, comps, nil
}

// usualCalls counts the calls that each value took in a sample of a day before; nil when that can't be read, or not to its end.
func (a *analysisRoutes) usualCalls(ctx context.Context, t *turns, q tracesAsked, split traceplan.Attribute) (*callCount, error) {
	win := listWindow{from: q.from - dayMs, to: q.to - dayMs}
	sample, missed, err := a.sampleTraces(ctx, t, q, q.steps.Then, win.from, win.to, usualTraces, usualTimes)
	if err != nil || missed > 0 || sample.comp.Stopped {
		return nil, canceled(ctx)
	}
	count := newCallCount(split, nil, false)
	reads, comps, err := a.callReads(q, win, sample, count)
	if err != nil {
		return nil, err
	}
	failed, err := a.some(ctx, t, len(reads), func(ctx context.Context, i int) error { return reads[i](ctx) })
	if err != nil {
		return nil, err
	}
	if n, _ := counting(failed); n > 0 || mergeCompleteness(comps...).Stopped {
		return nil, canceled(ctx)
	}
	return count, nil
}

// canceled is the error of a run that nobody waits for any more; nil when somebody does, whatever has failed.
func canceled(ctx context.Context) error {
	if errors.Is(ctx.Err(), context.Canceled) {
		return ctx.Err()
	}
	return nil
}

// countOf is how many steps the query finds in all.
func (a *analysisRoutes) countOf(ctx context.Context, q tracesAsked) (n int64, comp pulsusdb.Completeness, err error) {
	ns, comp, err := a.numbers(ctx, q, q.steps.Then("| count_over_time()"), q.from, q.to)
	for _, x := range ns {
		n += int64(x.Value)
	}
	return n, comp, err
}

// outsideNames finds attributes that may name what records nothing: texts that steps which send have and others lack, in 100 traces of the sample. Of those
// that always stand together one goes first, so that rarer ones have a place.
func (a *analysisRoutes) outsideNames(ctx context.Context, q tracesAsked, ids []string) ([]traceplan.Attribute, pulsusdb.Completeness, error) {
	ctx, cancel := context.WithTimeout(ctx, callOutsideWait)
	defer cancel()
	some := make([]string, 0, callIDs)
	for i := range min(callIDs, len(ids)) {
		some = append(some, ids[i*len(ids)/min(callIDs, len(ids))])
	}
	startNs, endNs := q.around()
	ns, comp, err := a.q.d.PulsusDB.TraceNumbers(ctx, q.rc, pulsusdb.TraceNumbersQuery{Query: traceplan.SendersOf(some, compareValues), StartNs: startNs, EndNs: endNs})
	if err != nil {
		return nil, comp, err
	}
	return pickOutside(ns), comp, nil
}

// slicesEven cuts [from, to) into n equal parts, without empty ones.
func slicesEven(from, to int64, n int) []timeSlice {
	var out []timeSlice
	for i := range int64(n) {
		if s := (timeSlice{from + (to-from)*i/int64(n), from + (to-from)*(i+1)/int64(n)}); s.at < s.to {
			out = append(out, s)
		}
	}
	return out
}
