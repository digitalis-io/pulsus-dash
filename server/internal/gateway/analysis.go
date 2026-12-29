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
// two stretches of them (logfields.go, T07-033), and how many series there are (cardinality.go,
// T07-034). What they share is here, and is there to keep them from taking the database from the
// boards: their own few places in the tenant's budget, one run for identical requests, and a deadline.

const (
	analysisDeadline = 20 * time.Second // of the whole work of a request
	analysisWait     = 2 * time.Second  // for a place
	cardinalityAge   = time.Minute
	cardinalityKept  = 32 // answers
)

type analysisRoutes struct {
	q       *dataRoutes
	places  sync.Map // binding ID → chan struct{}
	wait    time.Duration // for a place
	within  time.Duration // of the whole work of a run
	flights flights
	recent  recent
}

func newAnalysisRoutes(q *dataRoutes) *analysisRoutes {
	return &analysisRoutes{q: q, wait: analysisWait, within: analysisDeadline, recent: recent{now: q.now}}
}

func (a *analysisRoutes) mount(r chi.Router) {
	r.Post("/api/dash/v1/query/logql/fields", a.serveFields)
	r.Post("/api/dash/v1/query/logql/field-values", a.serveFieldValues)
	r.Post("/api/dash/v1/query/logql/compare", a.serveCompare)
	r.Get("/api/dash/v1/prom/cardinality", a.serveCardinality)
	r.Get("/api/dash/v1/prom/cardinality/{metric}", a.serveMetricCardinality)
}

// place runs one read in a place of the tenant's: a quarter of its calls at the most are of these
// routes, whoever asks. Without one in time the read is refused as any over the budget is.
func (a *analysisRoutes) place(ctx context.Context, rc *core.RequestCtx, read func() error) error {
	id := rc.Tenant.Binding.ID
	v, ok := a.places.Load(id)
	if !ok {
		v, _ = a.places.LoadOrStore(id, make(chan struct{}, max(1, a.q.d.PulsusDB.PerTenant()/4)))
	}
	ch := v.(chan struct{})
	t := time.NewTimer(a.wait)
	defer t.Stop()
	select {
	case ch <- struct{}{}:
		defer func() { <-ch }()
		return read()
	case <-t.C:
		return pulsusdb.NewError(pulsusdb.KindBusy)
	case <-ctx.Done():
		return ctx.Err()
	}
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
		defer func() {
			if p := recover(); p != nil {
				// Not p itself: it could hold a part of a line.
				a.q.d.Logger.ErrorContext(ctx, "panic", "stack", string(debug.Stack()))
				err = errors.New("panic")
			}
		}()
		return work(ctx)
	})
}

// flights makes one run of identical calls at the same time. Unlike a singleflight, the run ends when
// the last caller has gone, and not before.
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
}

func (g *flights) do(ctx context.Context, key string, deadline time.Duration, work func(context.Context) (any, error)) (any, error) {
	g.mu.Lock()
	f := g.m[key]
	if f == nil {
		if g.m == nil {
			g.m = map[string]*flight{}
		}
		wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), deadline)
		f = &flight{done: make(chan struct{}), cancel: cancel}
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
	case <-ctx.Done():
		g.mu.Lock()
		defer g.mu.Unlock()
		if f.waiting--; f.waiting == 0 {
			f.cancel()
			g.forget(key, f) // who comes now starts anew
		}
		return nil, ctx.Err()
	}
}

func (g *flights) forget(key string, f *flight) {
	if g.m[key] == f {
		delete(g.m, key)
	}
}

// recent keeps a few answers for a minute: names and numbers of metrics, never anything of a log line.
type recent struct {
	now func() time.Time
	mu  sync.Mutex
	m   map[string]kept
}

type kept struct {
	at time.Time
	v  any
}

func (c *recent) get(key string) (any, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	k, ok := c.m[key]
	return k.v, ok && c.now().Sub(k.at) < cardinalityAge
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
		if now.Sub(x.at) >= cardinalityAge {
			delete(c.m, k)
		} else if oldest == "" || x.at.Before(c.m[oldest].at) {
			oldest = k
		}
	}
	if len(c.m) >= cardinalityKept {
		delete(c.m, oldest)
	}
	c.m[key] = kept{now, v}
}
