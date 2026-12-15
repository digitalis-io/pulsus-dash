//go:build itest

package incidents

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:incident-grouping (#707 part 1): the grouper reads its topology from the topology cache,
// loaded by a cycle before every pass on the env's clock.

// topoEnv is a grouper over a topology cache whose loader reads the chain plus ledger–ledger-db
// at the clock, until fail is set.
type topoEnv struct {
	*genv
	cache *TopologyCache
	g     *Grouper
	fail  atomic.Bool
}

func newTopoEnv(t *testing.T, c storetest.Cluster) *topoEnv {
	t.Helper()
	te := &topoEnv{genv: newGEnv(t, c)}
	cache, err := NewTopologyCache(CacheOptions{Clock: te.clock.Now,
		Loader: GraphLoaderFunc(func(context.Context, core.OrgID) (GraphData, error) {
			if te.fail.Load() {
				return GraphData{}, errors.New("catalogue down")
			}
			return GraphData{Edges: append(chainEdges(), GraphEdge{"ledger", "ledger-db"}), AsOf: te.clock.Now()}, nil
		})})
	if err != nil {
		t.Fatal(err)
	}
	te.cache = cache
	te.g = te.grouperTopo(t, cache.Topology, nil)
	return te
}

// pass sets the clock, runs a cache cycle (the organisation asked first), then a grouper pass.
func (te *topoEnv) pass(t *testing.T, at time.Time) {
	t.Helper()
	te.clock.Set(at)
	_, _ = te.cache.Topology(itestCtx(t), te.org)
	te.cache.dispatch(itestCtx(t))
	te.cache.settle()
	te.work(t, te.g)
}

// stage opens INC-1 (ledger) and INC-2 (psp-api) and folds their origins: u1 on ledger explains
// payments, u2 on psp-api explains payments, checkout and gateway. It returns the incident ids.
func (te *topoEnv) stage(t *testing.T) (string, string) {
	t.Helper()
	te.emit(t, te.rule(t, "l"), 1, "firing", T0, "ledger")
	te.emit(t, te.rule(t, "p"), 1, "firing", at(1), "psp-api")
	te.pass(t, at(4))
	i1, i2 := te.incident(t, 1), te.incident(t, 2)
	incidentstest.WriteOrigin(t, te.tdb.SuperURL, te.org, i1, "u1", "ledger", []string{"payments"}, at(3))
	incidentstest.WriteOrigin(t, te.tdb.SuperURL, te.org, i2, "u2", "psp-api", []string{"payments", "checkout", "gateway"}, at(3))
	te.pass(t, at(4))
	te.pass(t, at(6))
	if n := te.n(t, "SELECT count(*) FROM incidents WHERE origin_unit IS NOT NULL"); n != 2 {
		t.Fatalf("%d incidents with an origin, want 2", n)
	}
	return i1.String(), i2.String()
}

// TestGrouperTopologyCacheJoins (acceptance 1, AI-039): payments, one hop from psp-api, joins
// INC-2 (0.81) over INC-1 (0.70, ledger unrelated); no merge; the topology never failed.
func TestGrouperTopologyCacheJoins(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			te := newTopoEnv(t, c)
			_, i2 := te.stage(t)
			y := te.rule(t, "y")
			te.emit(t, y, 1, "firing", at(5), "payments")
			te.pass(t, at(8))
			if got := te.incidentOf(t, y, 1); got != i2 {
				t.Errorf("y in %s, want INC-2 (one hop)", got)
			}
			if n := te.n(t, "SELECT count(*) FROM incidents WHERE merged_into IS NOT NULL"); n != 0 {
				t.Errorf("%d merged incidents, want 0", n)
			}
			if v := metricValue(t, te.reg, "dash_alerting_incident_topology_unavailable_total", ""); v != 0 {
				t.Errorf("topology_unavailable = %v, want 0", v)
			}
		})
	}
}

// TestGrouperTopologyCacheUnavailable (acceptance 2): the loader fails and the answer expires: y
// ties at 0.70 (SameEntity) and joins the earlier INC-1; the outage counts once; the visit commits.
func TestGrouperTopologyCacheUnavailable(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			te := newTopoEnv(t, c)
			i1, _ := te.stage(t)
			y := te.rule(t, "y")
			last := te.emit(t, y, 1, "firing", at(5), "payments")
			te.fail.Store(true)
			te.pass(t, at(6).Add(5*time.Minute+time.Second)) // the last AsOf (at(6)) + Stale + 1 s
			if got := te.incidentOf(t, y, 1); got != i1 {
				t.Errorf("y in %s, want INC-1 (SameEntity tie, the earlier)", got)
			}
			if v := metricValue(t, te.reg, "dash_alerting_incident_topology_unavailable_total", ""); v != 1 {
				t.Errorf("topology_unavailable = %v, want 1", v)
			}
			if got := te.n(t, "SELECT after_id FROM incident_grouper_state"); got != last {
				t.Errorf("after_id %d, want %d (the visit committed)", got, last)
			}
		})
	}
}
