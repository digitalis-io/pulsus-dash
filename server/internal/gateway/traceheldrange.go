package gateway

import (
	"cmp"
	"context"
	"crypto/sha256"
	"errors"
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

// Who held requests over time (SRF-088, T07-039): the source can't count it, so it is worked out from 20 traces of each slice of the time. A slice is
// kept as soon as it is done, also when the time then runs out: the next request goes on from there.

const (
	sliceTraces = 20
	// The newest two slices are read first, alone. If that was quick, the others follow in twos of four.
	firstSlices, moreSlices = 2, 4
	// quickRound is how long one round of reads may take at most for more slices at once.
	quickRound = 1500 * time.Millisecond
	// emptyRounds is how many rounds in a row may fail until the source is taken to refuse everything.
	emptyRounds = 3
	// sliceHeld is how many bytes of values are held of a slice while it is worked out.
	sliceHeld = 512 << 10
)

type heldRangeRequest struct {
	traceListCommon
	Split  *attributeIn `json:"split"`
	Slices *int         `json:"slices"`
}

// serveHeldRange is POST /api/dash/v1/traces/held/range.
func (a *analysisRoutes) serveHeldRange(w http.ResponseWriter, r *http.Request) {
	var req heldRangeRequest
	var split traceplan.Attribute
	most := 0
	q, ok := a.readTraces(w, r, &req, &req.traceListCommon, func(listWindow) (e *reqError) {
		if e = firstError(required("split", req.Split != nil), required("slices", req.Slices != nil)); e == nil {
			if split, e = req.Split.read("/split", true); e == nil {
				most, e = intIn("slices", req.Slices, 1, mostSlices, 0)
			}
		}
		return e
	})
	if !ok {
		return
	}
	if pe := q.steps.Countable(); pe != nil {
		writeReqError(w, tracePlanError(pe))
		return
	}
	// Who asks a little later asks for the same slices, so the work is known by them.
	times := slicesOf(q.from, q.to, most)
	question := key(q.rc, "held_range", q.steps.Then("").Query, split.Text())
	first, last := times[0], times[len(times)-1]
	run := question + "\x00" + strconv.Itoa(len(times)) + "\x00" + listWindow{first.at, last.to, q.within}.key()
	v, err := a.runWithin(r.Context(), q.within, run, func(ctx context.Context) (any, error) {
		return a.heldRange(ctx, a.turns(q.rc), q, split, times, sha256.Sum256([]byte(question)))
	})
	if err != nil {
		a.failTraces(w, r, err)
		return
	}
	out := v.(api.TraceHeldRangeResponse)
	a.done(r, "traces_held_range", q.rc, "asked", len(times), "slices", len(out.Slices))
	answerJSON(w, out)
}

func (a *analysisRoutes) heldRange(ctx context.Context, t *turns, q tracesAsked, split traceplan.Attribute, times []timeSlice, question [sha256.Size]byte) (api.TraceHeldRangeResponse, error) {
	done, failed := make([]*heldSlice, len(times)), make([]error, len(times))
	now := a.q.now()
	finished := func(i int) bool { return time.UnixMilli(times[i].to).Add(sliceDone).Compare(now) <= 0 }
	todo, tried := a.slicesToRead(times, done, question, now, finished)
	// A round without a slice may be the fault of these slices alone, so others follow; but a source that refuses isn't asked on and on.
	for quick, first, empty := false, true, 0; len(todo)+len(tried) > 0 && ctx.Err() == nil; first = false {
		var groups [][]int
		rounds, start := 2, time.Now()
		some := func(n int) { groups, todo = append(groups, todo[:min(n, len(todo))]), todo[min(n, len(todo)):] }
		switch {
		case first && len(todo) < firstSlices && len(tried) > 0: // so that each request gets further, however slow the source is
			groups, todo, tried = [][]int{append(todo, tried[0])}, nil, tried[1:]
		case len(todo) == 0: // each alone, since it may be the one that fails
			for range min(len(tried), map[bool]int{false: 1, true: 2}[quick]) {
				groups, tried = append(groups, tried[:1]), tried[1:]
			}
		case quick:
			if some(moreSlices); len(todo) > 0 {
				some(moreSlices)
			}
			rounds = moreSlices + 1
		default:
			some(firstSlices)
		}
		var wg sync.WaitGroup
		outs := make([][]sliceRead, len(groups))
		for g, some := range groups {
			wg.Go(func() {
				if err := a.caught(ctx, func() (err error) {
					outs[g], err = a.readSlices(ctx, t, q, split, times, some)
					return err
				}); err != nil {
					outs[g] = slices.Repeat([]sliceRead{{err: err, shared: len(some) > 1}}, len(some))
				}
			})
		}
		wg.Wait()
		if errors.Is(ctx.Err(), context.Canceled) {
			return api.TraceHeldRangeResponse{}, ctx.Err()
		}
		got, away := 0, false
		for g, some := range groups {
			for k, i := range some {
				x, key := outs[g][k], sliceKey{question, times[i]}
				switch {
				case x.err == nil:
					got++
					done[i] = x.slice
					if finished(i) && x.slice.whole() {
						a.slices.put(key, x.slice)
					} else {
						a.slices.try(key, !x.slice.whole())
					}
					continue
				case x.waited: // for another one that hung
				case x.shared && !isAway(x.err) && ctx.Err() == nil:
					tried = append(tried, i)
				default:
					a.slices.try(key, true)
				}
				failed[i], away = x.err, away || isAway(x.err)
			}
		}
		if got > 0 {
			empty = 0
		} else if empty++; away || empty == emptyRounds {
			break
		}
		quick = got > 0 && time.Since(start) < time.Duration(rounds)*a.quickIn
	}
	return heldRangeAnswer(times, done, failed)
}

// slicesToRead puts what is kept into done and answers the others in the order in which they are read: the newest first; but those that can't be
// kept yet take turns with the others, so that each run leaves something for the next one. tried are those that failed, hung or were stopped early
// before, those with the fewest tries first. They come last, so that they never keep the others away.
func (a *analysisRoutes) slicesToRead(times []timeSlice, done []*heldSlice, question [sha256.Size]byte, now time.Time, finished func(i int) bool) (todo, tried []int) {
	tries := make([]int, len(times))
	var anew, forGood []int
	for i := len(times) - 1; i >= 0; i-- {
		if times[i].at >= now.UnixMilli() {
			done[i] = &heldSlice{} // it hasn't begun
			continue
		}
		var note sliceNote
		done[i], note = a.slices.get(sliceKey{question, times[i]})
		switch tries[i] = note.tries; {
		case done[i] != nil:
		case tries[i] > 0:
			tried = append(tried, i)
		case finished(i):
			forGood = append(forGood, i)
		default:
			anew = append(anew, i)
		}
	}
	for i := range max(len(anew), len(forGood)) {
		for _, of := range [][]int{anew, forGood} {
			if i < len(of) {
				todo = append(todo, of[i])
			}
		}
	}
	slices.SortStableFunc(tried, func(x, y int) int { return cmp.Compare(tries[x], tries[y]) })
	return todo, tried
}

// isAway: the reads of other slices would fail for the same reason, which is time, the source being away or busy, or the query.
func isAway(err error) bool {
	var pe *pulsusdb.Error
	if errors.As(err, &pe) {
		return pe.Kind != pulsusdb.KindProtocol && pe.Kind != pulsusdb.KindTooBroad
	}
	return errors.Is(err, errTooLongAsked) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)
}

// sliceRead is a slice that was worked out, or why not.
type sliceRead struct {
	slice  *heldSlice
	err    error
	shared bool // the read that failed was for others as well
	waited bool // none of its own reads failed: there was no time left for them
}

// readSlices works out the slices some of times: a search for each, and one read for the steps of all that were found.
func (a *analysisRoutes) readSlices(ctx context.Context, t *turns, q tracesAsked, split traceplan.Attribute, times []timeSlice, some []int) ([]sliceRead, error) {
	found := make([]*pulsusdb.TraceSearchResult, len(some))
	failed, err := a.some(ctx, t, len(some), func(ctx context.Context, k int) (err error) {
		found[k], err = a.search(ctx, q, q.steps.Then(""), times[some[k]].at, times[some[k]].to, sliceTraces)
		return err
	})
	if err != nil {
		return nil, err
	}
	out := make([]sliceRead, len(some))
	in := map[string][]int{} // the slices of each trace: one may have steps in several
	var ids []string
	win := listWindow{from: maxLogTimeMs}
	for k, r := range found {
		if out[k].err = failed[k]; r == nil {
			continue
		}
		win.from, win.to = min(win.from, times[some[k]].at), max(win.to, times[some[k]].to)
		for _, x := range r.Traces {
			if in[x.TraceID] == nil {
				ids = append(ids, x.TraceID)
			}
			in[x.TraceID] = append(in[x.TraceID], k)
		}
	}
	slicesRead := make([]sliceCount, len(some))
	if len(ids) > 0 {
		var as []traceplan.Attribute
		if split.Scope != "" {
			as = append(as, split)
		}
		per := traceplan.IDsPerRead(as, len(ids))
		if per == 0 {
			return nil, errTooLongAsked
		}
		var mu sync.Mutex
		chunks := slices.Collect(slices.Chunk(ids, per))
		late := ctx.Err() != nil
		failed, err := a.some(ctx, t, len(chunks), func(ctx context.Context, i int) error {
			// Only at the end is it known whether the source read all of them to their ends.
			traces := make(map[string]heldNs, len(chunks[i]))
			comp, err := a.stepsOf(ctx, q.rc, win, chunks[i], as, func(x *pulsusdb.StepsOf) { traces[x.ID] = heldNsOf(x, split) })
			if err != nil {
				return err
			}
			mu.Lock()
			defer mu.Unlock()
			for _, id := range chunks[i] {
				h, ok := traces[id]
				h.about = h.about || comp.Stopped
				for _, k := range in[id] {
					c := &slicesRead[k]
					if c.stopped = c.stopped || comp.Stopped; ok {
						c.add(h)
					} else {
						c.unfound++
					}
				}
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
		for i, err := range failed {
			if err == nil {
				continue
			}
			for _, id := range chunks[i] {
				for _, k := range in[id] {
					out[k] = sliceRead{err: err, shared: len(some) > 1, waited: late}
				}
			}
		}
	}
	for k, r := range found {
		if out[k].err == nil {
			slicesRead[k].stopped = slicesRead[k].stopped || r.Completeness.Stopped
			out[k].slice = slicesRead[k].slice()
		}
	}
	return out, nil
}

// heldNs is how long the steps of each value held one trace.
type heldNs struct {
	ns                    map[pulsusdb.TraceValue]int64
	about, doubt, unnamed bool
	steps, unusable       int
}

func heldNsOf(x *pulsusdb.StepsOf, split traceplan.Attribute) (h heldNs) {
	if h.unusable = x.Unusable; len(x.Steps) == 0 {
		return h
	}
	h.steps = len(x.Steps)
	s := heldIn(x, split)
	t := tracefacts.NewTree(s.n, s.step)
	path := t.Path()
	h.about, _ = partOf(x)
	if h.doubt = tracefacts.InDoubt(path, func(step int32) valueAndName {
		i := int(t.Order[step])
		return valueAndName{s.value(i), s.name(i)}
	}); h.doubt {
		return h
	}
	h.ns = map[pulsusdb.TraceValue]int64{}
	for _, p := range path {
		if p.Step < 0 || p.To == p.From {
			continue
		}
		v := s.value(int(t.Order[p.Step]))
		if v.Type == pulsusdb.ListValue {
			h.unnamed, v = true, pulsusdb.TraceValue{}
		}
		h.ns[v] += p.To - p.From
	}
	return h
}

// sliceCount collects the traces of a slice.
type sliceCount struct {
	heldSlice
	each map[pulsusdb.TraceValue][]int64
	room int // bytes of values that are held
}

func (c *sliceCount) add(h heldNs) {
	if c.unusable += h.unusable; h.doubt {
		c.doubt++
		return
	}
	if len(h.ns) == 0 { // nobody held it
		if h.steps > 0 {
			c.instant++
		}
		return
	}
	c.traces++
	if h.about {
		c.about++
	}
	if h.unnamed {
		c.unnamed++
	}
	if c.each == nil {
		c.each = map[pulsusdb.TraceValue][]int64{}
	}
	for v, ns := range h.ns {
		if c.each[v] == nil {
			// Each trace may have values of its own. Those don't matter, since a value is listed only if it held half of the traces.
			if c.room += len(v.Value) + 100; c.room > sliceHeld {
				c.more = true
				continue
			}
		}
		c.each[v] = append(c.each[v], ns)
	}
}

func (c *sliceCount) slice() *heldSlice {
	out := c.heldSlice
	for v, ns := range c.each {
		if m := medianOf(ns, c.traces); m > 0 {
			out.held = append(out.held, heldShare{v, m})
		}
	}
	slices.SortFunc(out.held, func(a, b heldShare) int {
		return cmp.Or(cmp.Compare(b.ns, a.ns), cmp.Compare(a.value.Type, b.value.Type), cmp.Compare(a.value.Value, b.value.Value))
	})
	if len(out.held) > sliceValues {
		out.more = true
		out.held = slices.Clone(out.held[:sliceValues])
	}
	return &out
}

// medianOf is the median of n numbers, of which those that aren't in ns are 0.
func medianOf(ns []int64, n int) int64 {
	slices.Sort(ns)
	at := func(i int) int64 {
		if i -= n - len(ns); i >= 0 {
			return ns[i]
		}
		return 0
	}
	a, b := at((n-1)/2), at(n/2)
	return a + (b-a)/2
}

func heldRangeAnswer(times []timeSlice, done []*heldSlice, failed []error) (api.TraceHeldRangeResponse, error) {
	out := api.TraceHeldRangeResponse{Slices: make([]api.TraceHeldSlice, 0, len(times))}
	s, late, broken, stopped := newLeftOut(), 0, 0, 0
	var all heldSlice
	for i, x := range done {
		if x == nil {
			if failed[i] == nil || isAway(failed[i]) {
				late++
			} else {
				broken++
			}
			continue
		}
		all.about, all.doubt, all.unnamed, all.more = all.about+x.about, all.doubt+x.doubt, all.unnamed+x.unnamed, all.more || x.more
		all.unfound, all.unusable, all.instant = all.unfound+x.unfound, all.unusable+x.unusable, all.instant+x.instant
		if x.stopped {
			stopped++
		}
		one := api.TraceHeldSlice{At: times[i].at, To: &times[i].to, Traces: x.traces, Held: make([]api.TraceHeldBy, len(x.held))}
		if x.about > 0 {
			one.About = &x.about
		}
		for j, h := range x.held {
			one.Held[j] = api.TraceHeldBy{Value: toAPIValue(h.value), Ns: h.ns}
		}
		out.Slices = append(out.Slices, one)
	}
	if late+broken == len(times) {
		_, why := counting(failed)
		return out, cmp.Or(why, context.DeadlineExceeded)
	}
	parts := counted(len(times), "part", "parts") + " of the time"
	if late > 0 {
		s.missing(strconv.Itoa(late) + " of " + parts + " couldn't be read in time; what was read is kept, so asking again goes on from there")
	}
	if broken > 0 {
		s.missing("the data source failed for " + strconv.Itoa(broken) + " of " + parts + "; the others don't wait for these, and the next request tries them again")
	}
	if stopped > 0 {
		s.missing("the source stopped early in " + strconv.Itoa(stopped) + " of " + parts + ", so these are from fewer traces or steps; they are read again the next time")
	}
	if all.unfound > 0 {
		s.info(counted(all.unfound, "trace wasn't found again", "traces weren't found again"))
	}
	if all.about > 0 {
		s.info(counted(all.about, "trace was worked out from a part of its steps", "traces were worked out from a part of their steps"))
	}
	if all.doubt > 0 {
		s.info(counted(all.doubt, "trace isn't counted, since nobody can tell who held it", "traces aren't counted, since nobody can tell who held them"))
	}
	if all.instant > 0 {
		s.info(counted(all.instant, "trace isn't counted, since its first step has no length: it may still run", "traces aren't counted, since their first steps have no length: they may still run"))
	}
	if all.unnamed > 0 {
		s.info(counted(all.unnamed, "trace has a step whose value is a list or too long, shown as a step without one", "traces have steps whose value is a list or too long, shown as steps without one"))
	}
	s.unusable(all.unusable)
	if all.more {
		s.info("some parts of the time have very many values, of which not all are here")
	}
	out.Completeness = toAPI(s.c)
	return out, nil
}
