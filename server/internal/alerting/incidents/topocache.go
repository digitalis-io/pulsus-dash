package incidents

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// #707 part 1 (T16 §4.6.2): the leader-side topology cache. A grouper visit reads a cached
// snapshot and never waits on a load; Run loads the organisations asked for, in bounded jobs.

const (
	defaultRefresh    = 60 * time.Second // EST-046
	defaultStale      = 5 * time.Minute
	defaultIdle       = 10 * time.Minute
	defaultJobTimeout = 20 * time.Second
	defaultGrace      = 5 * time.Second
	defaultWorkers    = 4
	defaultMaxEdges   = 3_000_000
	// dispatchTick is Run's wall ticker; it bounds the detection of an abandoned job.
	dispatchTick = time.Second
)

// GraphLoader reads an organisation's graph (part 2: Postgres under RLS), only from Run. Contract
// (part 2 must meet it): return within 1 s of ctx's cancellation or deadline; read only org;
// AsOf at most 60 s before the read, advancing on every completed refresh of the source.
type GraphLoader interface {
	LoadGraph(ctx context.Context, org core.OrgID) (GraphData, error)
}

// GraphLoaderFunc is a function GraphLoader.
type GraphLoaderFunc func(ctx context.Context, org core.OrgID) (GraphData, error)

// LoadGraph calls f.
func (f GraphLoaderFunc) LoadGraph(ctx context.Context, org core.OrgID) (GraphData, error) {
	return f(ctx, org)
}

var (
	// ErrNoGraph is a loader's answer for an organisation without an entity graph: the cache then
	// answers SameEntity, not an outage.
	ErrNoGraph = errors.New("incidents: the organisation has no entity graph")
	// ErrTopologyLoad is the cache's answer before its first load of the organisation finished.
	ErrTopologyLoad = errors.New("incidents: topology not loaded")
	// ErrTopologyStale is the cache's answer once its answer is older than Stale.
	ErrTopologyStale = errors.New("incidents: topology stale")
)

// CacheOptions are the topology cache's dependencies and limits. Loader and Clock are required;
// a zero (or negative) limit takes its default.
type CacheOptions struct {
	Loader GraphLoader
	// Clock is the grouper's clock (the lease's Postgres clock).
	Clock func() time.Time
	// Refresh is the nominal start cadence of an organisation's loads: 0 → 60 s (EST-046).
	Refresh time.Duration
	// Stale is the age past which an answer expires: 0 → 5 min.
	Stale time.Duration
	// Idle is how long an organisation not asked for stays cached: 0 → 10 min.
	Idle time.Duration
	// JobTimeout is one job's ctx deadline, load and build together: 0 → 20 s.
	JobTimeout time.Duration
	// Grace: past JobTimeout + Grace a job is abandoned; Run waits Grace for its jobs: 0 → 5 s.
	Grace time.Duration
	// Workers is the job slots, one job per organisation at most: 0 → 4.
	Workers int
	// MaxEdges is the edge cap of one organisation's graph: 0 → 3 000 000.
	MaxEdges int
	// Logger nil discards.
	Logger *slog.Logger
	// Registerer nil keeps the metrics unregistered.
	Registerer prometheus.Registerer
}

// entry is an organisation's cache state.
type entry struct {
	// askedAt is the last ask (idle eviction); firstDue the first, fixed until the first job
	// starts: a never-loaded organisation's place in the queue.
	askedAt  time.Time
	firstDue time.Time
	// enq is the entry's place in arrival order, fixed at its first ask: it breaks equal due
	// times, so a later arrival never overtakes an earlier one.
	enq uint64
	// answered: an ok or none load finished. snap nil is none (SameEntity).
	answered bool
	snap     *Snapshot
	freshAt  time.Time
	// started: a job ran; startedAt is the last job's start.
	started   bool
	startedAt time.Time
	// job is the running job's token, 0 for none.
	job uint64
}

// TopologyCache is the topology seam's graph cache (T16 §4.6.2). Topology is the grouper's
// TopologyFunc; Run loads in the background. Snapshots are immutable and shared by pointer.
type TopologyCache struct {
	o     CacheOptions
	log   *slog.Logger
	build func(ctx context.Context, d GraphData, maxEdges int) (*Snapshot, error)
	tick  time.Duration
	wake  chan struct{} // capacity 1: Run dispatches
	ended chan struct{} // capacity 1: a job released its slot

	mu      sync.Mutex
	settled *sync.Cond // broadcast when a job releases its slot
	entries map[core.OrgID]*entry
	// stuck holds the abandoned job of an organisation until its goroutine exits; it outlives an
	// idle eviction.
	stuck    map[core.OrgID]uint64
	seq      uint64 // job tokens
	enqSeq   uint64 // arrival order of the entries
	inflight int    // jobs holding a slot
	live     int    // job goroutines, the abandoned ones included
	closed   bool

	loads     *prometheus.CounterVec
	edges     prometheus.Gauge
	abandoned prometheus.Counter
	lag       prometheus.Gauge
}

// Load results (the result label of loads_total and of the failure log).
const (
	resultOK        = "ok"
	resultNone      = "none"
	resultError     = "error"
	resultTooLarge  = "too_large"
	resultAbandoned = "abandoned"
)

// NewTopologyCache returns a cache with its metrics registered on o.Registerer.
func NewTopologyCache(o CacheOptions) (*TopologyCache, error) {
	if o.Loader == nil || o.Clock == nil {
		return nil, errors.New("incidents: the topology cache needs a loader and a clock")
	}
	durations := []struct {
		v *time.Duration
		d time.Duration
	}{{&o.Refresh, defaultRefresh}, {&o.Stale, defaultStale}, {&o.Idle, defaultIdle}, {&o.JobTimeout, defaultJobTimeout}, {&o.Grace, defaultGrace}}
	for _, x := range durations {
		if *x.v <= 0 {
			*x.v = x.d
		}
	}
	if o.Workers <= 0 {
		o.Workers = defaultWorkers
	}
	if o.MaxEdges <= 0 {
		o.MaxEdges = defaultMaxEdges
	}
	c := &TopologyCache{o: o, log: o.Logger, build: BuildSnapshot, tick: dispatchTick,
		wake: make(chan struct{}, 1), ended: make(chan struct{}, 1),
		entries: map[core.OrgID]*entry{}, stuck: map[core.OrgID]uint64{},
		loads: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_incident_topology_loads_total",
			Help: "Topology cache loads by result: ok, none (no entity graph), error, too_large (#707)."}, []string{"result"}),
		edges: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_incident_topology_edges",
			Help: "Distinct topology edges held by the cache, over the cached organisations (#707)."}),
		abandoned: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_incident_topology_abandoned_total",
			Help: "Topology loads abandoned past their timeout and grace (#707)."}),
		lag: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_incident_topology_refresh_lag_seconds",
			Help: "The oldest cached topology answer's age at the last dispatch (#707)."}),
	}
	c.settled = sync.NewCond(&c.mu)
	if c.log == nil {
		c.log = slog.New(slog.DiscardHandler)
	}
	for _, r := range []string{resultOK, resultNone, resultError, resultTooLarge} {
		c.loads.WithLabelValues(r)
	}
	if o.Registerer != nil {
		for _, m := range []prometheus.Collector{c.loads, c.edges, c.abandoned, c.lag} {
			if err := o.Registerer.Register(m); err != nil {
				return nil, fmt.Errorf("incidents topology metrics: %w", err)
			}
		}
	}
	return c, nil
}

// Topology is a TopologyFunc (§4.1). It never calls the loader and never blocks on a load: it
// answers from the organisation's entry under the mutex and wakes Run when a load is due.
func (c *TopologyCache) Topology(_ context.Context, org core.OrgID) (Hops, error) {
	now := c.o.Clock()
	c.mu.Lock()
	e := c.entries[org]
	if e == nil {
		c.enqSeq++
		c.entries[org] = &entry{askedAt: now, firstDue: now, enq: c.enqSeq}
		c.mu.Unlock()
		c.poke()
		return nil, ErrTopologyLoad
	}
	e.askedAt = now
	if !e.answered {
		c.mu.Unlock()
		return nil, ErrTopologyLoad
	}
	if now.Sub(e.freshAt) > c.o.Stale {
		c.mu.Unlock()
		c.poke()
		return nil, ErrTopologyStale
	}
	due := e.job == 0 && !now.Before(e.startedAt.Add(c.o.Refresh))
	snap := e.snap
	c.mu.Unlock()
	if due {
		c.poke()
	}
	if snap == nil {
		return SameEntity, nil
	}
	return snap.Hops(), nil
}

// poke wakes Run without blocking.
func (c *TopologyCache) poke() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// Run schedules jobs until ctx ends (every tick, on a wake and on a job's end), then waits at most
// Grace for the jobs in flight and marks the cache closed: a later result is discarded.
func (c *TopologyCache) Run(ctx context.Context) {
	c.mu.Lock()
	c.closed = false
	c.mu.Unlock()
	t := time.NewTicker(c.tick)
	defer t.Stop()
	for {
		c.dispatch(ctx)
		select {
		case <-ctx.Done():
			c.drain()
			return
		case <-t.C:
		case <-c.wake:
		}
	}
}

// drain waits at most Grace for the jobs holding a slot, then closes the cache.
func (c *TopologyCache) drain() {
	timer := time.NewTimer(c.o.Grace)
	defer timer.Stop()
wait:
	for {
		c.mu.Lock()
		n := c.inflight
		c.mu.Unlock()
		if n == 0 {
			break
		}
		select {
		case <-c.ended:
		case <-timer.C:
			break wait
		}
	}
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
}

// due is an organisation whose next load is due at at.
type due struct {
	org core.OrgID
	at  time.Time
	enq uint64
}

// dispatch is one scheduling step (§4.2): abandon the jobs past JobTimeout + Grace, drop the idle
// entries, set the refresh lag, and start the due loads, earliest due first (then the earliest
// first ask), while slots are free.
func (c *TopologyCache) dispatch(ctx context.Context) {
	now := c.o.Clock()
	var abandoned []core.OrgID
	c.mu.Lock()
	if ctx.Err() != nil {
		c.mu.Unlock()
		return
	}
	limit := c.o.JobTimeout + c.o.Grace
	var lag time.Duration
	var dues []due
	for org, e := range c.entries {
		if e.job != 0 && now.Sub(e.startedAt) > limit {
			c.stuck[org] = e.job
			e.job = 0
			c.inflight--
			c.abandoned.Inc()
			abandoned = append(abandoned, org)
		}
		if e.job == 0 && now.Sub(e.askedAt) > c.o.Idle {
			if e.snap != nil {
				c.edges.Sub(float64(e.snap.Edges()))
			}
			delete(c.entries, org)
			continue
		}
		if e.answered {
			lag = max(lag, now.Sub(e.freshAt))
		}
		if _, stuck := c.stuck[org]; e.job != 0 || stuck {
			continue
		}
		if !e.started {
			dues = append(dues, due{org, e.firstDue, e.enq})
		} else if next := e.startedAt.Add(c.o.Refresh); !now.Before(next) {
			dues = append(dues, due{org, next, e.enq})
		}
	}
	c.lag.Set(lag.Seconds())
	slices.SortFunc(dues, func(a, b due) int {
		if c := a.at.Compare(b.at); c != 0 {
			return c
		}
		return cmp.Compare(a.enq, b.enq)
	})
	for _, d := range dues {
		if c.inflight >= c.o.Workers {
			break
		}
		e := c.entries[d.org]
		c.seq++
		e.job, e.started, e.startedAt = c.seq, true, now
		c.inflight++
		c.live++
		go c.runJob(ctx, d.org, e.job)
	}
	c.mu.Unlock()
	for _, org := range abandoned {
		c.log.Warn("alerting_incident_topology_load_failed", "org", org.String(), "result", resultAbandoned)
	}
}

// runJob is one organisation's load and build under one JobTimeout deadline (mutex not held).
func (c *TopologyCache) runJob(ctx context.Context, org core.OrgID, token uint64) {
	jctx, cancel := context.WithTimeout(ctx, c.o.JobTimeout)
	d, err := c.o.Loader.LoadGraph(jctx, org)
	var snap *Snapshot
	if err == nil {
		snap, err = c.build(jctx, d, c.o.MaxEdges)
	}
	if jerr := jctx.Err(); jerr != nil && ctx.Err() == nil {
		// Past JobTimeout: whatever the loader or the build returned late is an error, so the
		// answer is kept (a cancelled Run is apply's case).
		snap, err = nil, jerr
	}
	cancel()
	if r := c.apply(ctx, org, token, d.AsOf, snap, err); r == resultError || r == resultTooLarge {
		// T12-018: the loader's error may name entities; only the organisation and the result.
		c.log.Warn("alerting_incident_topology_load_failed", "org", org.String(), "result", r)
	}
	c.release(org, token)
}

// apply records a job's outcome on its entry and returns the result counted; "" when discarded:
// the job was abandoned (its entry gone or another token), the cache closed or Run stopping.
func (c *TopologyCache) apply(ctx context.Context, org core.OrgID, token uint64, asOf time.Time, snap *Snapshot, err error) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.entries[org]
	if e == nil || e.job != token || c.closed || ctx.Err() != nil {
		return ""
	}
	var r string
	switch {
	case errors.Is(err, ErrNoGraph):
		r = resultNone
		if e.snap != nil {
			c.edges.Sub(float64(e.snap.Edges()))
		}
		e.answered, e.snap, e.freshAt = true, nil, e.startedAt
	case errors.Is(err, ErrGraphTooLarge):
		r = resultTooLarge
	case err != nil:
		r = resultError
	default:
		r = resultOK
		old := 0
		if e.snap != nil {
			old = e.snap.Edges()
		}
		c.edges.Add(float64(snap.Edges() - old))
		fresh := e.startedAt
		if asOf.Before(fresh) {
			fresh = asOf
		}
		e.answered, e.snap, e.freshAt = true, snap, fresh
	}
	c.loads.WithLabelValues(r).Inc()
	return r
}

// release frees the job's slot (an abandoned job's slot was freed at its abandonment: its
// organisation leaves stuck) and wakes Run.
func (c *TopologyCache) release(org core.OrgID, token uint64) {
	c.mu.Lock()
	c.live--
	if e := c.entries[org]; e != nil && e.job == token {
		e.job = 0
		c.inflight--
	} else if c.stuck[org] == token {
		delete(c.stuck, org)
	}
	c.settled.Broadcast()
	c.mu.Unlock()
	select {
	case c.ended <- struct{}{}:
	default:
	}
	c.poke()
}

// settle waits until no job holds a slot (tests).
func (c *TopologyCache) settle() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for c.inflight > 0 {
		c.settled.Wait()
	}
}

// liveJobs is the number of job goroutines, the abandoned ones included (tests).
func (c *TopologyCache) liveJobs() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.live
}
