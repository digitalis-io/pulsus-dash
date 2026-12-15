package incidents

import (
	"context"
	"math/rand/v2"
	"os"
	"runtime"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// bench:incident-topology-estate (#707, T05 §7.1): the snapshot of a large estate builds, holds
// and answers within the Large tier (T16 §4.6.2).

// estate is seed 707's large estate: 1.3M keys, 2.2M edges (1.2M pod→host runs-on, 1M service
// dependencies, 20 hub services of degree ≥ 5 000), and the hop queries of 1 000 Enters × 20
// candidates of 5 entities.
type estate struct {
	data    GraphData
	enters  []string
	cands   [][]string // 20 per Enter
	hubs    []string
	keysN   int
	depEdge int
}

const (
	estateServices = 50_000
	estateHosts    = 50_000
	estatePods     = 1_200_000
	estateHubs     = 20
	estateHubDeg   = 5_000
	estateDeps     = 1_000_000
)

func newEstate() *estate {
	r := rand.New(rand.NewPCG(707, 707)) // #nosec G404 -- a seeded test fixture
	svc := make([]string, estateServices)
	for i := range svc {
		svc[i] = "svc-" + strconv.Itoa(i)
	}
	host := make([]string, estateHosts)
	for i := range host {
		host[i] = "host-" + strconv.Itoa(i)
	}
	pod := make([]string, estatePods)
	edges := make([]GraphEdge, 0, estatePods+estateDeps)
	for i := range pod {
		pod[i] = "pod-" + strconv.Itoa(i)
		edges = append(edges, GraphEdge{pod[i], host[r.IntN(estateHosts)]})
	}
	hubs := svc[:estateHubs]
	for _, h := range hubs {
		for range estateHubDeg {
			edges = append(edges, GraphEdge{svc[estateHubs+r.IntN(estateServices-estateHubs)], h})
		}
	}
	for len(edges) < estatePods+estateDeps {
		edges = append(edges, GraphEdge{svc[r.IntN(estateServices)], svc[r.IntN(estateServices)]})
	}
	all := slices.Concat(svc, host, pod)
	es := &estate{data: GraphData{Edges: edges, AsOf: T0}, hubs: hubs, keysN: len(all), depEdge: estateDeps}
	pick := func() string {
		switch r.IntN(3) {
		case 0:
			return svc[r.IntN(len(svc))]
		case 1:
			return host[r.IntN(len(host))]
		}
		return pod[r.IntN(len(pod))]
	}
	for range 1000 {
		es.enters = append(es.enters, pick())
		for range 20 {
			c := make([]string, 5)
			for k := range c {
				c[k] = pick()
			}
			es.cands = append(es.cands, c)
		}
	}
	return es
}

// hopsPass is one visit's hops: every Enter against its 20 candidates.
func (es *estate) hopsPass(h Hops) int {
	n := 0
	for i, e := range es.enters {
		for _, c := range es.cands[i*20 : i*20+20] {
			if h(e, c) >= 0 {
				n++
			}
		}
	}
	return n
}

func heapInUse() uint64 {
	runtime.GC()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.HeapInuse
}

// TestTopologyEstateBudget is the enforced bench (TOPOLOGY_BENCH=enforce, no -race): the build
// within the Large tier (8 s) and 250 000 edges within the Standard tier (1 s), the heap ≤ 400 MB,
// Topology p99 ≤ 1 ms, one visit's hops ≤ 300 ms (median of 3).
func TestTopologyEstateBudget(t *testing.T) {
	if os.Getenv("TOPOLOGY_BENCH") != "enforce" {
		t.Skip("TOPOLOGY_BENCH=enforce runs the estate bench (make bench-incident-topology)")
	}
	es := newEstate()
	ctx := context.Background()
	// The phases' start times: the key sort (not cancellable inside, T16 §4.6.2) is "sort" to "rank".
	marks := map[string]time.Time{}
	phased := context.WithValue(ctx, buildPhaseKey{}, func(p string) { marks[p] = time.Now() })
	start := time.Now()
	s, err := BuildSnapshot(phased, es.data, 3_000_000)
	build := time.Since(start)
	if err != nil {
		t.Fatalf("build: %v", err)
	}
	t.Logf("estate: %d keys, %d edges given, %d kept; build %v; key sort (with the order fill) %v",
		es.keysN, len(es.data.Edges), s.Edges(), build, marks["rank"].Sub(marks["sort"]))
	if build > 8*time.Second {
		t.Errorf("build %v, want ≤ 8 s (Large tier)", build)
	}
	heap := heapInUse()
	t.Logf("heap in use with the estate and its snapshot: %d MB", heap>>20)
	if heap > 400<<20 {
		t.Errorf("heap %d MB, want ≤ 400 MB", heap>>20)
	}
	std := GraphData{Edges: es.data.Edges[:250_000]}
	start = time.Now()
	if _, err := BuildSnapshot(ctx, std, 3_000_000); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(start); d > time.Second {
		t.Errorf("250 000 edges built in %v, want ≤ 1 s (Standard tier)", d)
	} else {
		t.Logf("250 000 edges built in %v", d)
	}

	c, err := NewTopologyCache(CacheOptions{Clock: func() time.Time { return T0 },
		Loader: GraphLoaderFunc(func(context.Context, core.OrgID) (GraphData, error) { return es.data, nil })})
	if err != nil {
		t.Fatal(err)
	}
	c.build = func(context.Context, GraphData, int) (*Snapshot, error) { return s, nil }
	_, _ = c.Topology(ctx, orgA)
	c.dispatch(ctx)
	c.settle()
	lat := make([]time.Duration, 10_000)
	for i := range lat {
		st := time.Now()
		if _, err := c.Topology(ctx, orgA); err != nil {
			t.Fatalf("Topology: %v", err)
		}
		lat[i] = time.Since(st)
	}
	slices.Sort(lat)
	p99 := lat[len(lat)*99/100]
	t.Logf("Topology p99 %v", p99)
	if p99 > time.Millisecond {
		t.Errorf("Topology p99 %v, want ≤ 1 ms", p99)
	}

	var runs []time.Duration
	hits := 0
	for range 3 {
		h, _ := c.Topology(ctx, orgA)
		st := time.Now()
		hits = es.hopsPass(h)
		runs = append(runs, time.Since(st))
	}
	slices.Sort(runs)
	t.Logf("hops: 20 000 calls, %d within 3 hops; runs %v", hits, runs)
	if runs[1] > 300*time.Millisecond {
		t.Errorf("hops median %v, want ≤ 300 ms", runs[1])
	}
}

// BenchmarkTopologyEstateHops (report only): ns per hop call over the estate, one closure per
// visit of 20 000 calls.
func BenchmarkTopologyEstateHops(b *testing.B) {
	es := newEstate()
	s, err := BuildSnapshot(context.Background(), es.data, 3_000_000)
	if err != nil {
		b.Fatal(err)
	}
	for b.Loop() {
		es.hopsPass(s.Hops())
	}
	b.ReportMetric(float64(b.Elapsed().Nanoseconds())/float64(b.N)/20_000, "ns/hop")
}
