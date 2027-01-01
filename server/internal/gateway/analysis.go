package gateway

import (
	"context"
	"errors"
	"net/http"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// The routes that look at data to help with a query: the fields of log lines and what differs between
// two stretches of them (logfields.go, T07-033), how many series there are (cardinality.go, T07-034), how
// many lines the services have (places.go, T07-035), the reads of the PromQL page (promreads.go, T07-036 to T07-038), and the
// lists of traces (tracelists.go, T07-039). What they share is here, and is there to
// keep them from taking the database from the boards: their own few places in the tenant's budget, one run for identical requests, and a deadline.

const (
	analysisDeadline = 20 * time.Second // of the whole work of a request
	analysisWait     = 7 * time.Second  // for a place that others hold: longer than a read of log lines lasts (6 s); one of the cardinality may take 15 s
	cardinalityAge   = time.Minute
	cardinalityKept  = 32 // answers
)

type analysisRoutes struct {
	q       *dataRoutes
	places  sync.Map      // binding ID → chan struct{}
	wait    time.Duration // for a place
	within  time.Duration // of the whole work of a run
	flights flights
	recent  recent
	known   placesMemory
	prom    *promReads
	splits  recent        // of the traces of a query
	callers recent        // how the calls of a query are counted
	slices  *keptSlices   // of who held requests
	quickIn time.Duration // a round of reads for them, for more at once
	wholeIn time.Duration // for a trace that is read whole for a list
	counted keptReads     // of log lines: fields and kinds (logcounted.go)
	lines   lineTimes     // of reads of log lines

	sampleIn time.Duration // so long a list waits for a sample of lines

	begun              keptReads     // queries of everything (logbegin.go)
	beginIn, beginRead time.Duration // for one, and for one read of it
}

func newAnalysisRoutes(q *dataRoutes) *analysisRoutes {
	a := &analysisRoutes{q: q, wait: analysisWait, within: analysisDeadline, recent: recent{now: q.now, age: cardinalityAge, most: cardinalityKept}, known: placesMemory{now: q.now},
		splits: recent{now: q.now, age: splitsAge, most: splitsKept}, wholeIn: wholeWait,
		callers: recent{now: q.now, age: splitsAge, most: splitsKept}, slices: newKeptSlices(q.now), quickIn: quickRound}
	a.counted = keptReads{now: q.now, one: countedOfTenant, all: countedOfAll, most: keptMost, oldest: countedAgeLong}
	a.begun = keptReads{now: q.now, one: begunOfTenant, all: begunOfAll, most: keptMost, oldest: beginAge}
	a.lines, a.sampleIn = lineTimes{countTimeout, readTimeout, valuesTimeout}, analysisDeadline*3/4
	a.beginIn, a.beginRead = beginWithin, beginReadWithin
	a.prom = newPromReads(a)
	return a
}

func (a *analysisRoutes) mount(r chi.Router) {
	r.Post("/api/dash/v1/query/logql/fields", a.serveFields)
	r.Post("/api/dash/v1/query/logql/field-values", a.serveFieldValues)
	r.Post("/api/dash/v1/query/logql/compare", a.serveCompare)
	r.Post("/api/dash/v1/query/logql/patterns", a.servePatterns)
	r.Post("/api/dash/v1/query/logql/places", a.servePlaces)
	r.Post("/api/dash/v1/query/logql/begin", a.serveBegin)
	r.Get("/api/dash/v1/prom/cardinality", a.serveCardinality)
	r.Get("/api/dash/v1/prom/cardinality/{metric}", a.serveMetricCardinality)
	r.Post("/api/dash/v1/lists/names", a.prom.serveNames)
	r.Post("/api/dash/v1/lists/values", a.prom.serveValuesOf)
	r.Get("/api/dash/v1/prom/start", a.prom.serveStart)
	r.Post("/api/dash/v1/prom/lists", a.prom.serveLists)
	r.Post("/api/dash/v1/prom/label-heads", a.prom.serveLabelHeads)
	r.Post("/api/dash/v1/prom/values", a.prom.serveValues)
	r.Post("/api/dash/v1/prom/facets", a.prom.serveFacets)
	r.Post("/api/dash/v1/prom/joins", a.prom.serveJoins)
	r.Post("/api/dash/v1/prom/previews", a.prom.servePreviews)
	r.Post("/api/dash/v1/traces/splits", a.serveSplits)
	r.Post("/api/dash/v1/traces/groups", a.serveGroups)
	r.Post("/api/dash/v1/traces/compare", a.serveTraceCompare)
	r.Post("/api/dash/v1/traces/held", a.serveHeld)
	r.Post("/api/dash/v1/traces/held/range", a.serveHeldRange)
	r.Post("/api/dash/v1/traces/calls", a.serveCalls)
}

// budget is how many reads of these routes a tenant may have at once, whoever asks: a quarter of its calls.
func (a *analysisRoutes) budget() int { return max(1, a.q.d.PulsusDB.PerTenant()/4) }

// turns are the reads of one run: half of the budget at once at most, so one person never keeps a second
// one out, and none refuses itself, since its own reads wait for each other as long as the run lasts.
type turns struct {
	a  *analysisRoutes
	rc *core.RequestCtx
	ch chan struct{}
}

func (a *analysisRoutes) turns(rc *core.RequestCtx) *turns {
	return &turns{a: a, rc: rc, ch: make(chan struct{}, max(1, a.budget()/2))}
}

// read runs one read in a place of the tenant's. Without one in time it is refused as any call over the
// budget is. An error of ctx itself is returned as it is.
func (t *turns) read(ctx context.Context, read func() error) error {
	select {
	case t.ch <- struct{}{}:
		defer func() { <-t.ch }()
	case <-ctx.Done():
		return ctx.Err()
	}
	id := t.rc.Tenant.Binding.ID
	v, ok := t.a.places.Load(id)
	if !ok {
		v, _ = t.a.places.LoadOrStore(id, make(chan struct{}, t.a.budget()))
	}
	places := v.(chan struct{})
	wait := time.NewTimer(t.a.wait)
	defer wait.Stop()
	select {
	case places <- struct{}{}:
		defer func() { <-places }()
	case <-wait.C:
		return pulsusdb.NewError(pulsusdb.KindBusy)
	case <-ctx.Done():
		return ctx.Err()
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return read()
}

// key is what makes two requests one: the tenant's binding and data scope, and what is asked. Who asks
// doesn't count, since everybody who may ask gets the same answer; but a call with an access token has
// places of its own, so those are only one among themselves.
func key(rc *core.RequestCtx, kind string, parts ...string) string {
	b := rc.Tenant.Binding
	return strings.Join(append([]string{kind, core.ScopeEpoch("", b, rc.Scope), strconv.FormatInt(b.ScopeSeq, 10),
		strconv.FormatBool(rc.Actor.Token != uuid.Nil)}, parts...), "\x00")
}

// prepared resolves the tenant; false: the refusal is written.
func (a *analysisRoutes) prepared(w http.ResponseWriter, r *http.Request, tenant string, refuse func(*reqError)) (*core.RequestCtx, bool) {
	ctx, cancel := context.WithTimeout(r.Context(), analysisDeadline)
	defer cancel()
	tc, e := resolveTenant(ctx, a.q.d, tenant)
	if e == nil && a.q.d.PulsusDB == nil {
		e = a.q.failure(ctx, pulsusdb.NewError(pulsusdb.KindConfig))
	}
	if e != nil {
		refuse(e)
		return nil, false
	}
	rc := dataRequestCtx(r, tc)
	if !rc.Scope.IsFullTenant() { // before joining a run, which the client would refuse only for its first
		refuse(a.q.failure(ctx, pulsusdb.NewError(pulsusdb.KindScopeDenied)))
		return nil, false
	}
	return rc, true
}

// run does work once for all identical requests at the time.
func (a *analysisRoutes) run(ctx context.Context, key string, work func(context.Context) (any, error)) (any, error) {
	return a.flights.do(ctx, key, a.within, func(ctx context.Context) (v any, err error) {
		err = a.caught(ctx, func() error {
			v, err = work(ctx)
			return err
		})
		return v, err
	})
}

// caught runs f and makes a panic an error. Every goroutine of a run needs it: none is the request's, whose
// panics are caught, and one that isn't ends the server for everybody.
func (a *analysisRoutes) caught(ctx context.Context, f func() error) (err error) {
	defer func() {
		if p := recover(); p != nil {
			// Not p itself: it could hold a part of a line.
			a.q.d.Logger.ErrorContext(ctx, "panic", "stack", string(debug.Stack()))
			err = errors.New("panic")
		}
	}()
	return f()
}

// flights makes one run of identical calls at the same time. Unlike a singleflight, the run ends when
// the last caller has gone, and not before; unless it has said that it goes on by itself.
type flights struct {
	mu sync.Mutex
	m  map[string]*flight
}

type flight struct {
	done    chan struct{}
	v       any
	err     error
	waiting int
	cancel  context.CancelFunc
	alone   chan struct{} // closed: it goes on by itself, and nobody waits for it
	stays   bool          // it goes on to its end, whoever waits
}

// errGoesOn is for who waits for a run that goes on by itself: what it finds is kept.
var errGoesOn = errors.New("the run goes on by itself")

func (g *flights) do(ctx context.Context, key string, deadline time.Duration, work func(context.Context) (any, error)) (any, error) {
	g.mu.Lock()
	f := g.m[key]
	if f == nil {
		if g.m == nil {
			g.m = map[string]*flight{}
		}
		wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), deadline)
		f = &flight{done: make(chan struct{}), alone: make(chan struct{}), cancel: cancel}
		g.m[key] = f
		go func() {
			defer cancel()
			f.v, f.err = work(wctx)
			g.mu.Lock()
			g.forget(key, f)
			g.mu.Unlock()
			close(f.done)
		}()
	}
	f.waiting++
	g.mu.Unlock()
	select {
	case <-f.done:
		return f.v, f.err
	case <-f.alone:
		if closed(f.done) {
			return f.v, f.err
		}
		return nil, errGoesOn
	case <-ctx.Done():
		g.mu.Lock()
		defer g.mu.Unlock()
		if f.waiting--; f.waiting == 0 && !f.stays && !closed(f.alone) {
			f.cancel()
			g.forget(key, f) // who comes now starts anew
		}
		return nil, ctx.Err()
	}
}

// goOn lets the run under key go on when nobody waits for it, and tells those who do.
func (g *flights) goOn(key string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if f := g.m[key]; f != nil && !closed(f.alone) {
		close(f.alone)
	}
}

// stay lets the run under key go on to its end when nobody waits for it any more. Those who do go on waiting.
func (g *flights) stay(key string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if f := g.m[key]; f != nil {
		f.stays = true
	}
}

// over is closed when the run under key has ended; nil: there is none.
func (g *flights) over(key string) <-chan struct{} {
	g.mu.Lock()
	defer g.mu.Unlock()
	if f := g.m[key]; f != nil {
		return f.done
	}
	return nil
}

func closed(c chan struct{}) bool {
	select {
	case <-c:
		return true
	default:
		return false
	}
}

func (g *flights) forget(key string, f *flight) {
	if g.m[key] == f {
		delete(g.m, key)
	}
}

// recent keeps the most recent answers, a few and for a while: names and numbers, never anything of a log line or a value of an
// attribute.
type recent struct {
	now  func() time.Time
	age  time.Duration
	most int
	mu   sync.Mutex
	m    map[string]kept
}

type kept struct {
	at time.Time
	v  any
}

func (c *recent) get(key string) (any, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	k, ok := c.m[key]
	return k.v, ok && c.now().Sub(k.at) < c.age
}

func (c *recent) put(key string, v any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[string]kept{}
	}
	now := c.now()
	oldest := ""
	for k, x := range c.m {
		if now.Sub(x.at) >= c.age {
			delete(c.m, k)
		} else if oldest == "" || x.at.Before(c.m[oldest].at) {
			oldest = k
		}
	}
	if len(c.m) >= c.most {
		delete(c.m, oldest)
	}
	c.m[key] = kept{now, v}
}

// ended is an answer with the end, ms, of the time that it is about.
type ended struct {
	to int64
	v  any
}

func (c *recent) nearKey(key string, n int64) string { return key + "\x00" + strconv.FormatInt(n, 10) }

// near is what was kept for a question about a time that ends at to, ms, or less than age earlier or later. Times far apart are kept beside each other.
func (c *recent) near(key string, to int64) (any, bool) {
	age := c.age.Milliseconds()
	for n := to / age; n >= to/age-1; n-- { // the stretch of the clock that it ends in, and the one before
		if v, ok := c.get(c.nearKey(key, n)); ok {
			if x := v.(ended); to-x.to < age && x.to-to < age {
				return x.v, true
			}
		}
	}
	return nil, false
}

// putNear keeps the answer to it.
func (c *recent) putNear(key string, to int64, v any) {
	c.put(c.nearKey(key, to/c.age.Milliseconds()), ended{to, v})
}
