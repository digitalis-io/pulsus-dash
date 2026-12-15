package incidents

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// GraphLoader reads an organisation's graph.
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
	ErrNoGraph       = errors.New("incidents: the organisation has no entity graph")
	ErrTopologyLoad  = errors.New("incidents: topology not loaded")
	ErrTopologyStale = errors.New("incidents: topology stale")
)

// CacheOptions is a stub.
type CacheOptions struct {
	Loader     GraphLoader
	Clock      func() time.Time
	Refresh    time.Duration
	Stale      time.Duration
	Idle       time.Duration
	JobTimeout time.Duration
	Grace      time.Duration
	Workers    int
	MaxEdges   int
	Logger     *slog.Logger
	Registerer prometheus.Registerer
}

type entry struct {
	answered bool
	snap     *Snapshot
	freshAt  time.Time
}

// TopologyCache is a stub.
type TopologyCache struct {
	o         CacheOptions
	mu        sync.Mutex
	entries   map[core.OrgID]*entry
	inflight  int
	tick      time.Duration
	build     func(ctx context.Context, d GraphData, maxEdges int) (*Snapshot, error)
	loads     *prometheus.CounterVec
	edges     prometheus.Gauge
	abandoned prometheus.Counter
}

// NewTopologyCache is a stub.
func NewTopologyCache(o CacheOptions) (*TopologyCache, error) {
	return &TopologyCache{o: o, entries: map[core.OrgID]*entry{}, build: BuildSnapshot,
		loads:     prometheus.NewCounterVec(prometheus.CounterOpts{Name: "l"}, []string{"result"}),
		edges:     prometheus.NewGauge(prometheus.GaugeOpts{Name: "e"}),
		abandoned: prometheus.NewCounter(prometheus.CounterOpts{Name: "a"})}, nil
}

func (c *TopologyCache) Topology(ctx context.Context, org core.OrgID) (Hops, error) {
	return nil, ErrTopologyLoad
}
func (c *TopologyCache) Run(ctx context.Context)      { <-ctx.Done() }
func (c *TopologyCache) dispatch(ctx context.Context) {}
func (c *TopologyCache) settle()                      {}
func (c *TopologyCache) liveJobs() int                { return 0 }
