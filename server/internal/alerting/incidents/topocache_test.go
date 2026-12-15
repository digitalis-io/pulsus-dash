package incidents

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// #707 part 1: the leader-side topology cache (§3.2, §4.1, §4.2). A cycle is dispatch then
// settle: deterministic under the fake clock.

func orgN(n int) core.OrgID {
	return core.OrgID(uuid.MustParse(fmt.Sprintf("00000000-0000-0000-0000-%012d", n)))
}

var orgA, orgB = orgN(1), orgN(2)

// simClock is a settable clock whose waiters block until it reaches their time.
type simClock struct {
	mu    sync.Mutex
	cond  *sync.Cond
	now   time.Time
	waits map[*time.Time]struct{}
}

func newSimClock(t time.Time) *simClock {
	c := &simClock{now: t, waits: map[*time.Time]struct{}{}}
	c.cond = sync.NewCond(&c.mu)
	return c
}

func (c *simClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *simClock) Set(t time.Time) {
	c.mu.Lock()
	c.now = t
	c.mu.Unlock()
	c.cond.Broadcast()
}

// waitUntil blocks until the clock reaches t.
func (c *simClock) waitUntil(t time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.now.Before(t) {
		return
	}
	c.waits[&t] = struct{}{}
	for c.now.Before(t) {
		c.cond.Wait()
	}
	delete(c.waits, &t)
}

// blocked is the number of waiters whose time is still ahead.
func (c *simClock) blocked() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for w := range c.waits {
		if c.now.Before(*w) {
			n++
		}
	}
	return n
}

// countingLoader counts the calls per organisation; fn answers call n (1-based).
type countingLoader struct {
	mu    sync.Mutex
	calls map[core.OrgID]int
	fn    func(ctx context.Context, org core.OrgID, n int) (GraphData, error)
}

func newLoader(fn func(ctx context.Context, org core.OrgID, n int) (GraphData, error)) *countingLoader {
	return &countingLoader{calls: map[core.OrgID]int{}, fn: fn}
}

func (l *countingLoader) LoadGraph(ctx context.Context, org core.OrgID) (GraphData, error) {
	l.mu.Lock()
	l.calls[org]++
	n := l.calls[org]
	l.mu.Unlock()
	return l.fn(ctx, org, n)
}

func (l *countingLoader) n(org core.OrgID) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.calls[org]
}

func newTestCache(t *testing.T, o CacheOptions) *TopologyCache {
	t.Helper()
	c, err := NewTopologyCache(o)
	if err != nil {
		t.Fatalf("NewTopologyCache: %v", err)
	}
	return c
}

func (c *TopologyCache) cycle(ctx context.Context) {
	c.dispatch(ctx)
	c.settle()
}

func (c *TopologyCache) loadsOf(result string) float64 {
	return testutil.ToFloat64(c.loads.WithLabelValues(result))
}
func (c *TopologyCache) edgesHeld() float64 { return testutil.ToFloat64(c.edges) }

// answer is org's cached answer: its snapshot (nil for none) and freshAt; ok false without one.
func (c *TopologyCache) answer(org core.OrgID) (*Snapshot, time.Time, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.entries[org]
	if e == nil || !e.answered {
		return nil, time.Time{}, false
	}
	return e.snap, e.freshAt, true
}

func (c *TopologyCache) hasEntry(org core.OrgID) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.entries[org] != nil
}

func wantHops(t *testing.T, c *TopologyCache, org core.OrgID, e string, ents []string, want int) {
	t.Helper()
	h, err := c.Topology(context.Background(), org)
	if err != nil {
		t.Fatalf("Topology: %v, want hops", err)
	}
	if got := h(e, ents); got != want {
		t.Fatalf("hops(%q, %v) = %d, want %d", e, ents, got, want)
	}
}

func wantErr(t *testing.T, c *TopologyCache, org core.OrgID, want error) {
	t.Helper()
	h, err := c.Topology(context.Background(), org)
	if !errors.Is(err, want) || h != nil {
		t.Fatalf("Topology = (%v, %v), want (nil, %v)", h != nil, err, want)
	}
}

// chainData is the chain as a loader reads it at at.
func chainData(at time.Time) GraphData { return GraphData{Edges: chainEdges(), AsOf: at} }

// TestCacheFirstAsk (§4.1): the first ask answers ErrTopologyLoad without reading; the next
// cycle loads.
func TestCacheFirstAsk(t *testing.T) {
	clk := newSimClock(T0)
	ld := newLoader(func(context.Context, core.OrgID, int) (GraphData, error) { return chainData(clk.Now()), nil })
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: clk.Now})
	wantErr(t, c, orgA, ErrTopologyLoad)
	if n := ld.n(orgA); n != 0 {
		t.Fatalf("%d loader calls on the ask, want 0", n)
	}
	c.cycle(context.Background())
	wantHops(t, c, orgA, "payments", []string{"psp-api"}, 1)
	if n := ld.n(orgA); n != 1 {
		t.Errorf("%d loader calls, want 1", n)
	}
	if v := c.loadsOf("ok"); v != 1 {
		t.Errorf("loads{ok} = %v, want 1", v)
	}
	if v := c.edgesHeld(); v != 3 {
		t.Errorf("edges gauge = %v, want 3", v)
	}
}

// TestCacheNeverLoadsOnVisit (issue: wiring): a visit never waits on a load.
func TestCacheNeverLoadsOnVisit(t *testing.T) {
	release := make(chan struct{})
	ld := newLoader(func(ctx context.Context, _ core.OrgID, _ int) (GraphData, error) {
		select {
		case <-release:
		case <-ctx.Done():
			return GraphData{}, ctx.Err()
		}
		return chainData(time.Now()), nil
	})
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: time.Now})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { c.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()
	start := time.Now()
	for range 1000 {
		if h, err := c.Topology(ctx, orgA); !errors.Is(err, ErrTopologyLoad) || h != nil {
			t.Fatalf("Topology while loading = %v, want ErrTopologyLoad", err)
		}
	}
	if d := time.Since(start); d > 50*time.Millisecond {
		t.Errorf("1 000 Topology calls took %v, want ≤ 50 ms", d)
	}
	close(release)
	deadline := time.Now().Add(5 * time.Second)
	for {
		if h, err := c.Topology(ctx, orgA); err == nil {
			if got := h("payments", []string{"psp-api"}); got != 1 {
				t.Fatalf("hops = %d, want 1", got)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("no hops 5 s after the load was released")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// TestCacheNoGraphLifecycle (r1 #1, r1 #3): ErrNoGraph is SameEntity, zeroes the gauge and
// expires like a snapshot; a later graph replaces it.
func TestCacheNoGraphLifecycle(t *testing.T) {
	clk := newSimClock(T0)
	ld := newLoader(func(_ context.Context, _ core.OrgID, n int) (GraphData, error) {
		switch n {
		case 1:
			return chainData(T0), nil
		case 2:
			return GraphData{}, ErrNoGraph
		case 3, 4:
			return GraphData{}, errors.New("catalogue down")
		}
		return chainData(T0.Add(8 * time.Minute)), nil
	})
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: clk.Now})
	ctx := context.Background()
	wantErr(t, c, orgA, ErrTopologyLoad)
	c.cycle(ctx)
	if v := c.edgesHeld(); v != 3 {
		t.Fatalf("T0: gauge %v, want 3", v)
	}
	clk.Set(T0.Add(time.Minute))
	_, _ = c.Topology(ctx, orgA)
	c.cycle(ctx)
	wantHops(t, c, orgA, "e1", []string{"e1"}, 0)
	wantHops(t, c, orgA, "e1", []string{"e2"}, -1)
	wantHops(t, c, orgA, "payments", []string{"psp-api"}, -1)
	if v := c.edgesHeld(); v != 0 {
		t.Errorf("none: gauge %v, want 0", v)
	}
	if v := c.loadsOf("none"); v != 1 {
		t.Errorf("loads{none} = %v, want 1", v)
	}
	for _, m := range []time.Duration{2, 3} {
		clk.Set(T0.Add(m * time.Minute))
		_, _ = c.Topology(ctx, orgA)
		c.cycle(ctx)
	}
	if v := c.loadsOf("error"); v != 2 {
		t.Errorf("loads{error} = %v, want 2", v)
	}
	clk.Set(T0.Add(6 * time.Minute))
	wantHops(t, c, orgA, "e1", []string{"e1"}, 0)
	clk.Set(T0.Add(6*time.Minute + time.Second))
	wantErr(t, c, orgA, ErrTopologyStale)
	clk.Set(T0.Add(8 * time.Minute))
	c.cycle(ctx)
	wantHops(t, c, orgA, "payments", []string{"psp-api"}, 1)
	if v := c.edgesHeld(); v != 3 {
		t.Errorf("T0+8m: gauge %v, want 3", v)
	}
}

// TestCacheStale (§4.1): an answer older than Stale expires; a later ok load answers again.
func TestCacheStale(t *testing.T) {
	clk := newSimClock(T0)
	ld := newLoader(func(_ context.Context, _ core.OrgID, n int) (GraphData, error) {
		switch n {
		case 1:
			return chainData(T0), nil
		case 2:
			return GraphData{}, errors.New("catalogue down")
		}
		return chainData(T0.Add(7 * time.Minute)), nil
	})
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: clk.Now})
	ctx := context.Background()
	_, _ = c.Topology(ctx, orgA)
	c.cycle(ctx)
	clk.Set(T0.Add(2 * time.Minute))
	c.cycle(ctx)
	clk.Set(T0.Add(5 * time.Minute))
	wantHops(t, c, orgA, "payments", []string{"psp-api"}, 1)
	clk.Set(T0.Add(5*time.Minute + time.Second))
	wantErr(t, c, orgA, ErrTopologyStale)
	clk.Set(T0.Add(7 * time.Minute))
	c.cycle(ctx)
	wantHops(t, c, orgA, "payments", []string{"psp-api"}, 1)
}

// TestCacheRefreshDue (EST-046): no reload before Refresh; one at Refresh, whose data answers.
func TestCacheRefreshDue(t *testing.T) {
	clk := newSimClock(T0)
	ld := newLoader(func(_ context.Context, _ core.OrgID, n int) (GraphData, error) {
		d := chainData(clk.Now())
		if n > 1 {
			d.Edges = append(d.Edges, GraphEdge{"psp-api", "bank"})
		}
		return d, nil
	})
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: clk.Now})
	ctx := context.Background()
	_, _ = c.Topology(ctx, orgA)
	c.cycle(ctx)
	clk.Set(T0.Add(30 * time.Second))
	wantHops(t, c, orgA, "payments", []string{"bank"}, -1)
	c.cycle(ctx)
	if n := ld.n(orgA); n != 1 {
		t.Errorf("T0+30s: %d loads, want 1", n)
	}
	clk.Set(T0.Add(60 * time.Second))
	wantHops(t, c, orgA, "payments", []string{"bank"}, -1)
	c.cycle(ctx)
	if n := ld.n(orgA); n != 2 {
		t.Errorf("T0+60s: %d loads, want 2", n)
	}
	wantHops(t, c, orgA, "payments", []string{"bank"}, 2)
}

// TestCacheIdleDropped (§4.2): an entry not asked for Idle is dropped with its edges.
func TestCacheIdleDropped(t *testing.T) {
	clk := newSimClock(T0)
	ld := newLoader(func(context.Context, core.OrgID, int) (GraphData, error) { return chainData(clk.Now()), nil })
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: clk.Now})
	ctx := context.Background()
	_, _ = c.Topology(ctx, orgA)
	c.cycle(ctx)
	clk.Set(T0.Add(10*time.Minute + time.Second))
	c.cycle(ctx)
	if c.hasEntry(orgA) {
		t.Error("entry kept past Idle")
	}
	if v := c.edgesHeld(); v != 0 {
		t.Errorf("gauge %v, want 0", v)
	}
	wantErr(t, c, orgA, ErrTopologyLoad)
}

// TestCachePerOrg (tenancy): each organisation has its own answer and its own load.
func TestCachePerOrg(t *testing.T) {
	clk := newSimClock(T0)
	ld := newLoader(func(_ context.Context, org core.OrgID, _ int) (GraphData, error) {
		if org == orgB {
			return GraphData{}, ErrNoGraph
		}
		return chainData(clk.Now()), nil
	})
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: clk.Now})
	ctx := context.Background()
	_, _ = c.Topology(ctx, orgA)
	_, _ = c.Topology(ctx, orgB)
	c.cycle(ctx)
	wantHops(t, c, orgA, "payments", []string{"psp-api"}, 1)
	wantHops(t, c, orgB, "payments", []string{"psp-api"}, -1)
	if a, b := ld.n(orgA), ld.n(orgB); a != 1 || b != 1 {
		t.Errorf("loads A %d B %d, want 1 each", a, b)
	}
}

// TestCacheTooLargeKeepsOld (§4.2): a graph over MaxEdges keeps the answer it had.
func TestCacheTooLargeKeepsOld(t *testing.T) {
	clk := newSimClock(T0)
	ld := newLoader(func(_ context.Context, _ core.OrgID, n int) (GraphData, error) {
		d := chainData(clk.Now())
		if n > 1 {
			d.Edges = append(d.Edges, GraphEdge{"psp-api", "bank"})
		}
		return d, nil
	})
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: clk.Now, MaxEdges: 3})
	ctx := context.Background()
	_, _ = c.Topology(ctx, orgA)
	c.cycle(ctx)
	clk.Set(T0.Add(time.Minute))
	c.cycle(ctx)
	if v := c.loadsOf("too_large"); v != 1 {
		t.Errorf("loads{too_large} = %v, want 1", v)
	}
	wantHops(t, c, orgA, "payments", []string{"psp-api"}, 1)
	if v := c.edgesHeld(); v != 3 {
		t.Errorf("gauge %v, want 3", v)
	}
}

// runCache runs c until the returned stop; stop reports how long Run took to return.
func runCache(c *TopologyCache) (stop func() time.Duration) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { c.Run(ctx); close(done) }()
	return func() time.Duration {
		start := time.Now()
		cancel()
		<-done
		return time.Since(start)
	}
}

func (c *TopologyCache) wantNoLoads(t *testing.T) {
	t.Helper()
	for _, r := range []string{"ok", "none", "error", "too_large"} {
		if v := c.loadsOf(r); v != 0 {
			t.Errorf("loads{%s} = %v, want 0", r, v)
		}
	}
}

// TestCacheCancelDuringLoad (r2 #2): Run returns promptly; the cancelled load changes nothing.
func TestCacheCancelDuringLoad(t *testing.T) {
	entered := make(chan struct{}, 1)
	ld := newLoader(func(ctx context.Context, _ core.OrgID, _ int) (GraphData, error) {
		entered <- struct{}{}
		<-ctx.Done()
		return GraphData{}, ctx.Err()
	})
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: time.Now})
	stop := runCache(c)
	_, _ = c.Topology(context.Background(), orgA)
	recv(t, entered, "the load")
	if d := stop(); d > time.Second {
		t.Errorf("Run returned after %v, want ≤ 1 s", d)
	}
	if _, _, ok := c.answer(orgA); ok {
		t.Error("the cancelled load answered")
	}
	c.wantNoLoads(t)
}

// bigGraph is n edges over n/2 keys.
func bigGraph(n int) GraphData {
	keys := make([]string, n/2)
	for i := range keys {
		keys[i] = "k" + strconv.Itoa(i)
	}
	r := rand.New(rand.NewPCG(707, 2)) // #nosec G404 -- a seeded test fixture
	edges := make([]GraphEdge, n)
	for i := range edges {
		edges[i] = GraphEdge{keys[r.IntN(len(keys))], keys[r.IntN(len(keys))]}
	}
	return GraphData{Edges: edges}
}

// TestCacheCancelDuringBuild (r2 #2): a build observes the cancellation.
func TestCacheCancelDuringBuild(t *testing.T) {
	d := bigGraph(2_000_000)
	ld := newLoader(func(context.Context, core.OrgID, int) (GraphData, error) { return d, nil })
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: time.Now})
	building := make(chan struct{}, 1)
	c.build = func(ctx context.Context, d GraphData, maxEdges int) (*Snapshot, error) {
		building <- struct{}{}
		return BuildSnapshot(ctx, d, maxEdges)
	}
	stop := runCache(c)
	_, _ = c.Topology(context.Background(), orgA)
	recv(t, building, "the build")
	time.Sleep(10 * time.Millisecond)
	if d := stop(); d > time.Second {
		t.Errorf("Run returned after %v, want ≤ 1 s", d)
	}
	if _, _, ok := c.answer(orgA); ok {
		t.Error("the cancelled build answered")
	}
	c.wantNoLoads(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	if _, err := BuildSnapshot(ctx, d, 3_000_000); !errors.Is(err, context.Canceled) {
		t.Errorf("BuildSnapshot on a cancelled ctx: %v, want context.Canceled", err)
	}
	if el := time.Since(start); el > 100*time.Millisecond {
		t.Errorf("BuildSnapshot on a cancelled ctx took %v, want ≤ 100 ms", el)
	}
}

// recv waits up to 5 s for what to start.
func recv(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("%s never started", what)
	}
}

// waitFor polls cond every 5 ms until within; false past it.
func waitFor(within time.Duration, cond func() bool) bool {
	deadline := time.Now().Add(within)
	for !cond() {
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(5 * time.Millisecond)
	}
	return true
}

// stuckLoader: S blocks on unblock (ignoring ctx) on its first call and answers ErrNoGraph later;
// every other organisation reads the chain.
func stuckLoader(s core.OrgID, entered, unblock chan struct{}) *countingLoader {
	return newLoader(func(_ context.Context, org core.OrgID, n int) (GraphData, error) {
		if org == s {
			if n == 1 {
				entered <- struct{}{}
				<-unblock
				return chainData(time.Now()), nil
			}
			return GraphData{}, ErrNoGraph
		}
		return chainData(time.Now()), nil
	})
}

// TestCacheAbandonsStuckLoader (r2 #2, r3 #2): a loader ignoring its ctx loses its slot past
// JobTimeout + Grace; its organisation gets no second job while the first lives, even across an
// idle eviction; its late result is discarded.
func TestCacheAbandonsStuckLoader(t *testing.T) {
	s, h := orgA, orgB
	entered, unblock := make(chan struct{}, 1), make(chan struct{})
	ld := stuckLoader(s, entered, unblock)
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: time.Now, Workers: 1, JobTimeout: 100 * time.Millisecond,
		Grace: 100 * time.Millisecond, Idle: 300 * time.Millisecond})
	c.tick = 20 * time.Millisecond
	stop := runCache(c)
	defer stop()
	_, _ = c.Topology(context.Background(), s)
	recv(t, entered, "the load")
	started := time.Now()
	_, _ = c.Topology(context.Background(), h)
	if !waitFor(400*time.Millisecond-time.Since(started), func() bool { _, _, ok := c.answer(h); return ok }) {
		t.Fatal("H not loaded within 400 ms of S's start")
	}
	if v := testutil.ToFloat64(c.abandoned); v != 1 {
		t.Errorf("abandoned_total = %v, want 1", v)
	}
	if !waitFor(2*time.Second, func() bool { return !c.hasEntry(s) }) {
		t.Fatal("S not evicted as idle")
	}
	_, _ = c.Topology(context.Background(), s)
	time.Sleep(200 * time.Millisecond)
	if n := ld.n(s); n != 1 {
		t.Fatalf("S loaded %d times while its first job lives, want 1", n)
	}
	close(unblock)
	if !waitFor(2*time.Second, func() bool { return ld.n(s) == 2 }) {
		t.Fatal("S not loaded again after its stuck job ended")
	}
	if !waitFor(2*time.Second, func() bool { _, _, ok := c.answer(s); return ok }) {
		t.Fatal("S's second load did not answer")
	}
	if v := c.loadsOf("ok"); v != 1 {
		t.Errorf("loads{ok} = %v, want 1 (H only: S's late result discarded)", v)
	}
	if v := c.loadsOf("none"); v != 1 {
		t.Errorf("loads{none} = %v, want 1", v)
	}
}

// TestCacheRunReturnsWithStuckLoader (r2 #2): Run waits at most Grace for a stuck loader, whose
// late result is discarded.
func TestCacheRunReturnsWithStuckLoader(t *testing.T) {
	entered, unblock := make(chan struct{}, 1), make(chan struct{})
	ld := stuckLoader(orgA, entered, unblock)
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: time.Now, Workers: 1, JobTimeout: 100 * time.Millisecond,
		Grace: 100 * time.Millisecond})
	c.tick = 20 * time.Millisecond
	stop := runCache(c)
	_, _ = c.Topology(context.Background(), orgA)
	recv(t, entered, "the load")
	if d := stop(); d > 300*time.Millisecond {
		t.Errorf("Run returned after %v, want ≤ Grace + 200 ms", d)
	}
	close(unblock)
	if !waitFor(2*time.Second, func() bool { return c.liveJobs() == 0 }) {
		t.Fatal("the stuck job never ended")
	}
	if _, _, ok := c.answer(orgA); ok {
		t.Error("the late result answered")
	}
	c.wantNoLoads(t)
}

// syncBuffer is a goroutine-safe log sink.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// TestCacheLogsNoEntity (T12-018): a failed load logs the organisation and the result, never the
// loader's error text (it may name entities).
func TestCacheLogsNoEntity(t *testing.T) {
	clk := newSimClock(T0)
	var buf syncBuffer
	ld := newLoader(func(context.Context, core.OrgID, int) (GraphData, error) {
		return GraphData{}, errors.New("edge payments unreadable")
	})
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: clk.Now, Logger: slog.New(slog.NewJSONHandler(&buf, nil))})
	_, _ = c.Topology(context.Background(), orgA)
	c.cycle(context.Background())
	out := buf.String()
	for _, want := range []string{`"msg":"alerting_incident_topology_load_failed"`, `"org":"` + orgA.String() + `"`, `"result":"error"`} {
		if !bytes.Contains([]byte(out), []byte(want)) {
			t.Errorf("log %q lacks %s", out, want)
		}
	}
	if bytes.Contains([]byte(out), []byte("payments")) {
		t.Errorf("log %q names an entity", out)
	}
}

// simOrg is one organisation of the cadence simulation.
type simOrg struct {
	org     core.OrgID
	from    time.Time // first asked
	failing bool      // ignores ctx, fails at its call + 30 s
	// dur is job n's load and build durations, in seconds.
	dur func(n int) (load, build int)
}

// simResult is what the simulation saw per organisation: the successful completions and the
// largest age of a held answer.
type simResult struct {
	completions map[core.OrgID][]time.Time
	starts      map[core.OrgID][]time.Time
	ends        map[core.OrgID][]time.Time
	maxAge      time.Duration
	maxOverlap  map[core.OrgID]int
}

// quiesce waits until every live job waits on a time ahead of the clock.
func quiesce(t *testing.T, clk *simClock, c *TopologyCache) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for clk.blocked() != c.liveJobs() {
		if time.Now().After(deadline) {
			t.Fatalf("no quiescence: %d blocked, %d live", clk.blocked(), c.liveJobs())
		}
		time.Sleep(50 * time.Microsecond)
	}
}

// simulate drives a cache over orgs for 15 simulated minutes in 1 s steps: asks every started
// organisation, dispatches, and checks the answers never go stale.
func simulate(t *testing.T, o CacheOptions, orgs []simOrg) simResult {
	t.Helper()
	clk := newSimClock(T0)
	byOrg := map[core.OrgID]simOrg{}
	for _, s := range orgs {
		byOrg[s.org] = s
	}
	res := simResult{completions: map[core.OrgID][]time.Time{}, starts: map[core.OrgID][]time.Time{},
		ends: map[core.OrgID][]time.Time{}, maxOverlap: map[core.OrgID]int{}}
	var mu sync.Mutex
	running := map[core.OrgID]int{}
	o.Loader = newLoader(func(_ context.Context, org core.OrgID, n int) (GraphData, error) {
		s := byOrg[org]
		call := clk.Now()
		if s.failing {
			clk.waitUntil(call.Add(30 * time.Second))
			return GraphData{}, errors.New("catalogue down")
		}
		mu.Lock()
		running[org]++
		res.maxOverlap[org] = max(res.maxOverlap[org], running[org])
		res.starts[org] = append(res.starts[org], call)
		mu.Unlock()
		load, build := s.dur(n)
		clk.waitUntil(call.Add(time.Duration(load) * time.Second))
		d := chainData(call.Add(-60 * time.Second))
		d.Aliases = map[string]string{"sim-org": org.String(), "sim-build": strconv.Itoa(build)}
		return d, nil
	})
	o.Clock = clk.Now
	c := newTestCache(t, o)
	c.build = func(ctx context.Context, d GraphData, maxEdges int) (*Snapshot, error) {
		build, _ := strconv.Atoi(d.Aliases["sim-build"])
		org := core.OrgID(uuid.MustParse(d.Aliases["sim-org"]))
		clk.waitUntil(clk.Now().Add(time.Duration(build) * time.Second))
		mu.Lock()
		running[org]--
		res.ends[org] = append(res.ends[org], clk.Now())
		mu.Unlock()
		return BuildSnapshot(ctx, d, maxEdges)
	}
	ctx := context.Background()
	last := map[core.OrgID]*Snapshot{}
	for now := T0; !now.After(T0.Add(15 * time.Minute)); now = now.Add(time.Second) {
		clk.Set(now)
		quiesce(t, clk, c)
		for _, s := range orgs {
			if now.Before(s.from) {
				continue
			}
			_, err := c.Topology(ctx, s.org)
			if !s.failing && len(res.completions[s.org]) > 0 && err != nil {
				t.Fatalf("%s at %v: %v after its first load", s.org, now.Sub(T0), err)
			}
		}
		c.dispatch(ctx)
		quiesce(t, clk, c)
		c.mu.Lock()
		if c.inflight > c.o.Workers {
			t.Errorf("at %v: %d jobs at once, want ≤ %d", now.Sub(T0), c.inflight, c.o.Workers)
		}
		c.mu.Unlock()
		for _, s := range orgs {
			snap, freshAt, ok := c.answer(s.org)
			if !ok || s.failing {
				continue
			}
			if snap != last[s.org] {
				last[s.org] = snap
				res.completions[s.org] = append(res.completions[s.org], now)
			}
			res.maxAge = max(res.maxAge, now.Sub(freshAt))
		}
	}
	for _, s := range orgs {
		if !s.failing && len(res.completions[s.org]) < 10 {
			t.Errorf("%s completed %d loads in 15 min, want ≥ 10", s.org, len(res.completions[s.org]))
		}
	}
	return res
}

// maxGap is the largest gap between successive times.
func maxGap(ts []time.Time) time.Duration {
	var g time.Duration
	for i := 1; i < len(ts); i++ {
		g = max(g, ts[i].Sub(ts[i-1]))
	}
	return g
}

// seededDur draws job n's durations of org i: load + build in [0, total] (load in [0, load] and
// build in [0, build] when total is 0).
func seededDur(i, total, load, build int) func(n int) (int, int) {
	return func(n int) (int, int) {
		r := rand.New(rand.NewPCG(707, uint64(i)<<20|uint64(n))) // #nosec G404 G115 -- a seeded test fixture; small non-negative ints
		if total > 0 {
			d := r.IntN(total + 1)
			l := r.IntN(d + 1)
			return l, d - l
		}
		return r.IntN(load + 1), r.IntN(build + 1)
	}
}

// tier is healthy organisations with the given durations plus failing ones, all asked at T0.
func tier(healthy, failing int, dur func(i int) func(n int) (int, int)) []simOrg {
	var orgs []simOrg
	for i := range healthy {
		orgs = append(orgs, simOrg{org: orgN(100 + i), from: T0, dur: dur(i)})
	}
	for i := range failing {
		orgs = append(orgs, simOrg{org: orgN(900 + i), from: T0, failing: true})
	}
	return orgs
}

// TestCacheRefreshCadence (§4.2, r4 #1, r4 #2, r5): under the fake clock, each tier's healthy
// organisations complete within its gap bound and never go stale; no more than Workers jobs run;
// one job per organisation.
func TestCacheRefreshCadence(t *testing.T) {
	checkTier := func(t *testing.T, res simResult, orgs []simOrg, gap, age time.Duration) {
		t.Helper()
		var worst time.Duration
		for _, s := range orgs {
			if s.failing {
				continue
			}
			worst = max(worst, maxGap(res.completions[s.org]))
			if g := maxGap(res.completions[s.org]); g > gap {
				t.Errorf("%s: completion gap %v, want ≤ %v", s.org, g, gap)
			}
			if n := res.maxOverlap[s.org]; n > 1 {
				t.Errorf("%s: %d jobs at once, want 1", s.org, n)
			}
		}
		t.Logf("worst completion gap %v (bound %v), worst age %v (bound %v)", worst, gap, res.maxAge, age)
		if res.maxAge > age {
			t.Errorf("worst age %v, want ≤ %v", res.maxAge, age)
		}
	}
	t.Run("standard", func(t *testing.T) {
		orgs := tier(5, 2, func(i int) func(int) (int, int) { return seededDur(i, 3, 0, 0) })
		checkTier(t, simulate(t, CacheOptions{Workers: 4}, orgs), orgs, 111*time.Second, 171*time.Second)
	})
	t.Run("standard full", func(t *testing.T) {
		orgs := tier(46, 2, func(i int) func(int) (int, int) { return seededDur(i, 3, 0, 0) })
		checkTier(t, simulate(t, CacheOptions{Workers: 4}, orgs), orgs, 111*time.Second, 171*time.Second)
	})
	t.Run("r4 case", func(t *testing.T) {
		var orgs []simOrg
		for i := range 4 {
			orgs = append(orgs, simOrg{org: orgN(100 + i), from: T0, dur: func(n int) (int, int) {
				if n == 1 {
					return 1, 0
				}
				return 2, 1
			}})
		}
		fifth := simOrg{org: orgN(200), from: T0.Add(time.Second), dur: func(int) (int, int) { return 1, 0 }}
		orgs = append(orgs, fifth)
		res := simulate(t, CacheOptions{Workers: 4}, orgs)
		checkTier(t, res, orgs, 111*time.Second, 171*time.Second)
		if g := maxGap(res.completions[fifth.org]); g > 66*time.Second {
			t.Errorf("the fifth: completion gap %v, want ≤ 66 s", g)
		}
	})
	t.Run("large", func(t *testing.T) {
		orgs := tier(7, 1, func(i int) func(int) (int, int) { return seededDur(i, 0, 8, 8) })
		checkTier(t, simulate(t, CacheOptions{Workers: 4}, orgs), orgs, 108*time.Second, 168*time.Second)
	})
	t.Run("overrun", func(t *testing.T) {
		o := simOrg{org: orgN(300), from: T0, dur: func(int) (int, int) { return 70, 0 }}
		res := simulate(t, CacheOptions{Workers: 4, JobTimeout: 90 * time.Second}, []simOrg{o})
		if n := res.maxOverlap[o.org]; n > 1 {
			t.Errorf("O: %d jobs at once, want 1", n)
		}
		starts, ends := res.starts[o.org], res.ends[o.org]
		for i := 1; i < len(starts) && i <= len(ends); i++ {
			if d := starts[i].Sub(ends[i-1]); d < 0 || d > time.Second {
				t.Errorf("O: job %d started %v after the previous end, want within 1 s", i+1, d)
			}
		}
	})
}

// TestCacheFirstLoadFIFO (code review r1 #1): a never-loaded organisation keeps its place in the
// queue however often it is asked; later arrivals wait behind it.
func TestCacheFirstLoadFIFO(t *testing.T) {
	clk := newSimClock(T0)
	release := make(chan struct{})
	busy, a, b, c3 := orgN(10), orgN(13), orgN(11), orgN(12) // a sorts after b and c3
	var mu sync.Mutex
	var order []core.OrgID
	ld := newLoader(func(_ context.Context, org core.OrgID, _ int) (GraphData, error) {
		if org == busy {
			<-release
		} else {
			mu.Lock()
			order = append(order, org)
			mu.Unlock()
		}
		return chainData(clk.Now()), nil
	})
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: clk.Now, Workers: 1})
	ctx := context.Background()
	_, _ = c.Topology(ctx, busy)
	c.dispatch(ctx) // the one worker is busy
	for i, org := range []core.OrgID{a, b, c3} {
		clk.Set(T0.Add(time.Duration(i+1) * time.Second))
		_, _ = c.Topology(ctx, org)
		c.dispatch(ctx)
	}
	for i := range 5 { // a is asked again on every visit
		clk.Set(T0.Add(time.Duration(4+i) * time.Second))
		_, _ = c.Topology(ctx, a)
		c.dispatch(ctx)
	}
	close(release)
	c.settle()
	for range 3 {
		c.cycle(ctx)
	}
	mu.Lock()
	defer mu.Unlock()
	if want := []core.OrgID{a, b, c3}; !slices.Equal(order, want) {
		t.Errorf("first loads in order %v, want %v (first asked first)", order, want)
	}
}

// TestCacheLateResultIsError (code review r1 #2): a load that returns after its JobTimeout, before
// its abandonment, counts as an error and keeps the answer, a success and ErrNoGraph alike.
func TestCacheLateResultIsError(t *testing.T) {
	clk := newSimClock(T0)
	ld := newLoader(func(ctx context.Context, _ core.OrgID, n int) (GraphData, error) {
		if n == 1 {
			return chainData(clk.Now()), nil
		}
		<-ctx.Done() // past the job's deadline, then an answer anyway
		if n == 2 {
			d := chainData(clk.Now())
			d.Edges = append(d.Edges, GraphEdge{"psp-api", "bank"})
			return d, nil
		}
		return GraphData{}, ErrNoGraph
	})
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: clk.Now, JobTimeout: 20 * time.Millisecond, Grace: time.Hour})
	ctx := context.Background()
	_, _ = c.Topology(ctx, orgA)
	c.cycle(ctx)
	for i, m := range []time.Duration{1, 2} {
		clk.Set(T0.Add(m * time.Minute))
		c.cycle(ctx)
		if v := c.loadsOf("error"); v != float64(i+1) {
			t.Errorf("late load %d: loads{error} = %v, want %d", i+1, v, i+1)
		}
		wantHops(t, c, orgA, "payments", []string{"psp-api"}, 1)
		wantHops(t, c, orgA, "payments", []string{"bank"}, -1)
	}
	if ok, none := c.loadsOf("ok"), c.loadsOf("none"); ok != 1 || none != 0 {
		t.Errorf("loads{ok} = %v, loads{none} = %v, want 1 and 0", ok, none)
	}
	if v := c.edgesHeld(); v != 3 {
		t.Errorf("gauge %v, want 3", v)
	}
}

// TestCacheFirstLoadArrivalOrder (code review r2 #2): on a fixed clock, never-loaded organisations
// asked at the same time load in the order they were first asked, not in id order.
func TestCacheFirstLoadArrivalOrder(t *testing.T) {
	clk := newSimClock(T0)
	release := make(chan struct{})
	busy := orgN(30)
	arrivals := []core.OrgID{orgN(23), orgN(22), orgN(21)} // ids in reverse order
	var mu sync.Mutex
	var order []core.OrgID
	ld := newLoader(func(_ context.Context, org core.OrgID, _ int) (GraphData, error) {
		if org == busy {
			<-release
		} else {
			mu.Lock()
			order = append(order, org)
			mu.Unlock()
		}
		return chainData(clk.Now()), nil
	})
	c := newTestCache(t, CacheOptions{Loader: ld, Clock: clk.Now, Workers: 1})
	ctx := context.Background()
	_, _ = c.Topology(ctx, busy)
	c.dispatch(ctx)
	for _, org := range arrivals {
		_, _ = c.Topology(ctx, org)
		c.dispatch(ctx)
	}
	_, _ = c.Topology(ctx, arrivals[0]) // asked again, same time
	close(release)
	c.settle()
	for range 3 {
		c.cycle(ctx)
	}
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(order, arrivals) {
		t.Errorf("first loads in order %v, want arrival order %v", order, arrivals)
	}
}
