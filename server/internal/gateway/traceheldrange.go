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

// toRead is a slice that is to be read.
type toRead struct {
	i int // in the order of time
	sliceNote
}

func (a *analysisRoutes) heldRange(ctx context.Context, t *turns, q tracesAsked, split traceplan.Attribute, times []timeSlice, question [sha256.Size]byte) (api.TraceHeldRangeResponse, error) {
	now := a.q.now()
	run := &heldRun{a: a, t: t, q: q, split: split, times: times}
	done, why := make([]*heldSlice, len(times)), make([]error, len(times))
	todo := a.slicesToRead(times, done, question, now)
	for _, x := range todo {
		if x.failed { // until it is tried again
			why[x.i] = errBroken
		}
	}
	known := make([]bool, len(times)) // to be read alone, from earlier requests
	for _, x := range todo {
		known[x.i] = x.alone
	}
	hung := map[sliceKey]int{} // with their tries: whether by themselves or because the source is gone shows when another one is read later
	for quick, any, empty := false, false, 0; len(todo) > 0 && ctx.Err() == nil && (any || empty < emptyRounds); {
		start := time.Now()
		groups, rest, rounds := groupsOf(todo, quick)
		todo = rest
		var wg sync.WaitGroup
		outs := make([][]sliceRead, len(groups))
		for g, some := range groups {
			wg.Go(func() {
				if err := a.caught(ctx, func() (err error) {
					outs[g], err = run.read(ctx, some)
					return err
				}); err != nil {
					outs[g] = slices.Repeat([]sliceRead{{err: err, sent: true, shared: len(some) > 1}}, len(some))
				}
			})
		}
		wg.Wait()
		if errors.Is(ctx.Err(), context.Canceled) {
			return api.TraceHeldRangeResponse{}, ctx.Err()
		}
		got, again, away := 0, 0, false
		var first []toRead
		for g, some := range groups {
			for k, x := range some {
				out, key := outs[g][k], sliceKey{question, times[x.i]}
				over := ctx.Err() != nil
				switch {
				case out.err == nil:
					got++
					done[x.i] = out.slice
					switch {
					case !out.slice.whole():
						a.slices.note(key, sliceNote{tries: x.tries + 1})
					case finishedAt(times[x.i], now):
						a.slices.put(key, out.slice)
					default: // whatever was known of it is over
						a.slices.note(key, sliceNote{})
					}
				case !out.sent && !isHung(out.err), isAway(out.err): // no fault of its own
					why[x.i], away = out.err, away || isAway(out.err)
				case out.shared && !over: // whose fault it was shows when each is read alone
					x.alone = true
					note := sliceNote{tries: x.tries + 1, alone: known[x.i]}
					if again++; isHung(out.err) {
						todo = append(todo, x)
					} else {
						first, note.alone = append(first, x), true
					}
					a.slices.note(key, note) // in case the time is over before that
				default:
					why[x.i] = out.err
					note := sliceNote{tries: x.tries + 1, alone: known[x.i]}
					switch {
					case over: // it isn't known whether this one hung or all are slow
					case isHung(out.err):
						if hung[key] = note.tries; !x.alone { // once more alone, after all others
							x.alone = true
							todo = append(todo, x)
						}
					default:
						note.alone, note.failed = true, true
					}
					a.slices.note(key, note)
				}
			}
		}
		todo = append(first, todo...)
		if got > 0 {
			any, empty = true, 0
			for key, tries := range hung { // the source answers for others, so these hang by themselves
				a.slices.note(key, sliceNote{tries: tries, alone: true})
			}
			clear(hung)
		} else if again == 0 {
			empty++ // a source that refuses isn't asked on and on
		}
		if got == 0 && away {
			break
		}
		quick = got > 0 && time.Since(start) < time.Duration(rounds)*a.quickIn
	}
	return heldRangeAnswer(times, done, why)
}

func finishedAt(s timeSlice, now time.Time) bool {
	return time.UnixMilli(s.to).Add(sliceDone).Compare(now) <= 0
}

// slicesToRead puts what is kept into done and answers the others in the order in which they are read: the newest first; but those that can't be
// kept yet take turns with the others, so that each run leaves something for the next one. Those that were tried in vain before come after them, and
// last those that are read alone, always those with the fewest tries first: so none keeps another away.
func (a *analysisRoutes) slicesToRead(times []timeSlice, done []*heldSlice, question [sha256.Size]byte, now time.Time) (todo []toRead) {
	var anew, forGood []toRead
	for i := len(times) - 1; i >= 0; i-- {
		if times[i].at >= now.UnixMilli() {
			done[i] = &heldSlice{} // it hasn't begun
			continue
		}
		x := toRead{i: i}
		if done[i], x.sliceNote = a.slices.get(sliceKey{question, times[i]}); done[i] != nil {
			continue
		}
		if finishedAt(times[i], now) {
			forGood = append(forGood, x)
		} else {
			anew = append(anew, x)
		}
	}
	for i := range max(len(anew), len(forGood)) {
		for _, of := range [][]toRead{anew, forGood} {
			if i < len(of) {
				todo = append(todo, of[i])
			}
		}
	}
	slices.SortStableFunc(todo, func(x, y toRead) int { return cmp.Or(compareBool(x.alone, y.alone), cmp.Compare(x.tries, y.tries)) })
	return todo
}

// groupsOf takes the slices of the next round from todo: a group shares one read of steps, and two groups are read at once if the source is quick or each has
// one slice. rounds is how many reads one after the other that are.
func groupsOf(todo []toRead, quick bool) (groups [][]toRead, rest []toRead, rounds int) {
	most := firstSlices
	if quick {
		most = moreSlices
	}
	for len(todo) > 0 && len(groups) < 2 {
		n := 1
		for !todo[0].alone && n < min(most, len(todo)) && !todo[n].alone {
			n++
		}
		if len(groups) == 1 && !quick && n+len(groups[0]) > 2 {
			break
		}
		groups, todo = append(groups, todo[:n:n]), todo[n:]
		rounds = max(rounds, n)
	}
	return groups, todo, rounds*len(groups)/2 + 1
}

// errHung: a read took far longer than others of the same kind, or than there is time for.
var errHung = errors.New("the read took too long")

// errBroken: the source failed for a slice at an earlier request.
var errBroken = errors.New("the source failed before")

func isHung(err error) bool {
	var pe *pulsusdb.Error
	return errors.Is(err, errHung) || errors.As(err, &pe) && pe.Kind == pulsusdb.KindTimeout
}

// isAway: the reads of other slices would fail for the same reason, which is the source being away or busy, or the query.
func isAway(err error) bool {
	var pe *pulsusdb.Error
	if isHung(err) {
		return false
	}
	if errors.As(err, &pe) {
		return pe.Kind != pulsusdb.KindProtocol && pe.Kind != pulsusdb.KindTooBroad
	}
	return errors.Is(err, errTooLongAsked) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)
}

// sliceRead is a slice that was worked out, or why not.
type sliceRead struct {
	slice  *heldSlice
	err    error
	sent   bool // the read that failed was sent, or it waits for none
	shared bool // and it was for others as well
}

// heldRun reads slices for one request.
type heldRun struct {
	a     *analysisRoutes
	t     *turns
	q     tracesAsked
	split traceplan.Attribute
	times []timeSlice
	mu    sync.Mutex
	took  time.Duration // the first search that answered; 0: none has yet
	first []func()      // what is to be done then
}

// within runs a read for at most most. A search is given up as well when it takes far longer than the first one that answered: the others of its group
// wait for it.
func (r *heldRun) within(ctx context.Context, most time.Duration, search bool, read func(context.Context) error) error {
	rctx, cancel := context.WithTimeout(ctx, most)
	defer cancel()
	if search {
		late := func() { time.AfterFunc(5*r.took+min(2*time.Second, r.q.within/8), cancel) }
		r.mu.Lock()
		if r.took > 0 {
			late()
		} else {
			r.first = append(r.first, late)
		}
		r.mu.Unlock()
	}
	start := time.Now()
	err := read(rctx)
	if err == nil && search {
		r.mu.Lock()
		if r.took == 0 {
			r.took = max(1, time.Since(start))
			for _, late := range r.first {
				late()
			}
			r.first = nil
		}
		r.mu.Unlock()
	}
	if err != nil && ctx.Err() == nil && rctx.Err() != nil {
		return errHung
	}
	return err
}

// read works out the slices some: a search for each, and one read for the steps of all that were found.
func (r *heldRun) read(ctx context.Context, some []toRead) ([]sliceRead, error) {
	a, q, split, times := r.a, r.q, r.split, r.times
	most := q.within / 2
	if some[0].alone {
		most = q.within / 4 // it failed or hung before, and others wait
	}
	found := make([]*pulsusdb.TraceSearchResult, len(some))
	out := make([]sliceRead, len(some))
	failed, err := a.some(ctx, r.t, len(some), func(ctx context.Context, k int) error {
		out[k].sent = true
		return r.within(ctx, most, true, func(ctx context.Context) (err error) {
			found[k], err = a.search(ctx, q, q.steps.Then(""), times[some[k].i].at, times[some[k].i].to, sliceTraces)
			return err
		})
	})
	if err != nil {
		return nil, err
	}
	in := map[string][]int{} // the slices of each trace: one may have steps in several
	var ids []string
	win := listWindow{from: maxLogTimeMs}
	for k, r := range found {
		if out[k].err = failed[k]; r == nil {
			continue
		}
		win.from, win.to = min(win.from, times[some[k].i].at), max(win.to, times[some[k].i].to)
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
		sent := make([]bool, len(chunks))
		failed, err := a.some(ctx, r.t, len(chunks), func(ctx context.Context, i int) error {
			// Only at the end is it known whether the source read all of them to their ends.
			traces := make(map[string]heldNs, len(chunks[i]))
			var comp pulsusdb.Completeness
			sent[i] = true
			if err := r.within(ctx, most, false, func(ctx context.Context) (err error) {
				comp, err = a.stepsOf(ctx, q.rc, win, chunks[i], as, func(x *pulsusdb.StepsOf) { traces[x.ID] = heldNsOf(x, split) })
				return err
			}); err != nil {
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
					out[k] = sliceRead{err: err, sent: sent[i], shared: len(some) > 1}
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

func heldRangeAnswer(times []timeSlice, done []*heldSlice, why []error) (api.TraceHeldRangeResponse, error) {
	out := api.TraceHeldRangeResponse{Slices: make([]api.TraceHeldSlice, 0, len(times))}
	s, late, broken, stopped := newLeftOut(), 0, 0, 0
	var all heldSlice
	for i, x := range done {
		if x == nil {
			if why[i] == nil || isAway(why[i]) || isHung(why[i]) {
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
		for _, err := range why {
			if err != nil && !isHung(err) && !errors.Is(err, errBroken) {
				return out, err
			}
		}
		if late == 0 {
			return out, pulsusdb.NewError(pulsusdb.KindProtocol)
		}
		return out, context.DeadlineExceeded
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
