//go:build itest

package main

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"golang.org/x/sync/semaphore"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The heartbeat itests' Postgres connection budget (#739). Each in-process replica holds up to
// postgres.pool_max connections on its main pool and the lease connections (docs/server/
// database.md#connections-per-replica). The heartbeat itests run up to four replicas each, in
// parallel with each other and with the rest of the package, against clusters at the default
// max_connections (100). So the harness caps each replica's main pool and admits at most
// hbClusterReplicas heartbeat replicas per cluster at once: a test reserves its peak number of
// replicas before it starts any, and waits while the others hold theirs.
const (
	// hbPoolMax is the heartbeat replicas' postgres.pool_max.
	hbPoolMax = 4
	// hbLeaseConns are a replica's lease connections: the lease loop's, the reserved release
	// connection and four LISTENs (the lease, the rule cache, the delivery jobs, the alert feed).
	hbLeaseConns = 6
	// hbReplicaBudget bounds one replica's connections.
	hbReplicaBudget = hbPoolMax + hbLeaseConns
	// hbClusterReplicas heartbeat replicas at most run on one cluster at once: at most 70
	// connections, which leaves the rest of the package and the tests' own queries 27 of the 97
	// a default cluster admits.
	hbClusterReplicas = 7
	// connSample is the connection sampler's interval.
	connSample = 250 * time.Millisecond
)

var (
	hbGatesMu sync.Mutex
	hbGates   = map[string]*semaphore.Weighted{}
)

// hbGate returns the cluster's replica admission (FIFO, so a four-replica test is not starved).
func hbGate(cluster string) *semaphore.Weighted {
	hbGatesMu.Lock()
	defer hbGatesMu.Unlock()
	g, ok := hbGates[cluster]
	if !ok {
		g = semaphore.NewWeighted(hbClusterReplicas)
		hbGates[cluster] = g
	}
	return g
}

// reserve admits n replicas of this test on its cluster, waiting while other heartbeat tests hold
// the cluster's budget, and released when the test ends. It caps the replicas' main pools at
// hbPoolMax and samples the database's connections: each replica must stay within
// hbReplicaBudget. Call it before any replica starts; start fails beyond n live replicas.
func (p *hbEnv) reserve(t *testing.T, n int) {
	t.Helper()
	if n < 1 || n > hbClusterReplicas {
		t.Fatalf("reserve %d replicas: want 1 to %d", n, hbClusterReplicas)
	}
	if p.reserved != 0 || p.replicas.Load() != 0 {
		t.Fatalf("reserve: call it once, before any replica starts")
	}
	g := hbGate(p.cluster)
	began := time.Now()
	if err := g.Acquire(context.Background(), int64(n)); err != nil {
		t.Fatal(err)
	}
	if w := time.Since(began); w > time.Second {
		t.Logf("waited %v for %d of the %s cluster's heartbeat replicas", w.Round(time.Second), n, p.cluster)
	}
	p.reserved = n
	p.env = append(p.env, fmt.Sprintf("PULSUS_DASH_POSTGRES_POOL_MAX=%d", hbPoolMax))
	p.conns = sampleConns(t, p.db.SuperURL)
	t.Cleanup(func() { g.Release(int64(n)) })
}

// admit counts one more live replica; it fails beyond the reservation.
func (p *hbEnv) admit(t *testing.T) {
	t.Helper()
	if live := p.live.Add(1); live > int32(p.reserved) {
		t.Fatalf("replica %d live with %d reserved: call reserve with the test's peak", live, p.reserved)
	}
}

// connPeaks samples pg_stat_activity of one database and keeps each application_name's peak.
type connPeaks struct {
	mu    sync.Mutex
	peak  map[string]int
	total int
	err   error
}

// sampleConns starts sampling the test database's client connections every connSample on its own
// superuser connection, until the test ends; then each replica's peak is checked against
// hbReplicaBudget and logged.
func sampleConns(t *testing.T, superURL string) *connPeaks {
	t.Helper()
	cp := &connPeaks{peak: map[string]int{}}
	ctx, cancel := context.WithCancel(context.Background())
	conn, err := pgx.Connect(ctx, superURL)
	if err != nil {
		cancel()
		t.Fatalf("connection sampler: %v", err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		tick := time.NewTicker(connSample)
		defer tick.Stop()
		for {
			cp.sample(ctx, conn)
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
			}
		}
	}()
	t.Cleanup(func() {
		cancel()
		<-done
		_ = conn.Close(context.Background())
		cp.check(t)
	})
	return cp
}

func (cp *connPeaks) sample(ctx context.Context, conn *pgx.Conn) {
	rows, err := conn.Query(ctx, `SELECT application_name, count(*)::int FROM pg_stat_activity
		WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
		GROUP BY 1`)
	if err != nil {
		cp.mu.Lock()
		if ctx.Err() == nil && cp.err == nil {
			cp.err = err
		}
		cp.mu.Unlock()
		return
	}
	now := map[string]int{}
	for rows.Next() {
		var name string
		var n int
		if err = rows.Scan(&name, &n); err != nil {
			break
		}
		now[name] = n
	}
	rows.Close()
	if err == nil {
		err = rows.Err()
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if err != nil {
		if ctx.Err() == nil && cp.err == nil {
			cp.err = err
		}
		return
	}
	total := 0
	for name, n := range now {
		total += n
		if n > cp.peak[name] {
			cp.peak[name] = n
		}
		// A replica's peak is its two pools' peak at one instant.
		if base, ok := strings.CutSuffix(name, "-lease"); ok && strings.HasPrefix(base, "hb") {
			if s := now[base] + n; s > cp.peak[base+"+lease"] {
				cp.peak[base+"+lease"] = s
			}
		}
	}
	if total > cp.total {
		cp.total = total
	}
}

// replicas returns each replica's peak (main, lease, both at once), by replica name.
func (cp *connPeaks) replicas() map[string][3]int {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	out := map[string][3]int{}
	for name, n := range cp.peak {
		if !strings.HasPrefix(name, "hb") || strings.Contains(name, "-") || strings.Contains(name, "+") {
			continue
		}
		out[name] = [3]int{n, cp.peak[name+"-lease"], cp.peak[name+"+lease"]}
	}
	return out
}

func (cp *connPeaks) check(t *testing.T) {
	t.Helper()
	cp.mu.Lock()
	err, total := cp.err, cp.total
	cp.mu.Unlock()
	if err != nil {
		t.Errorf("connection sampler: %v", err)
	}
	rs := cp.replicas()
	names := make([]string, 0, len(rs))
	for name := range rs {
		names = append(names, name)
	}
	sort.Strings(names)
	var b strings.Builder
	for _, name := range names {
		r := rs[name]
		fmt.Fprintf(&b, " %s=%d+%d", name, r[0], r[1])
		if r[0] > hbPoolMax || r[1] > hbLeaseConns || r[2] > hbReplicaBudget {
			t.Errorf("replica %s peaked at %d connections (%d main, %d lease), want at most %d (%d main, %d lease)",
				name, r[2], r[0], r[1], hbReplicaBudget, hbPoolMax, hbLeaseConns)
		}
	}
	t.Logf("peak connections: database %d; replicas (main+lease):%s", total, b.String())
}

// TestHeartbeatReplicaConnections (#739): one heartbeat replica, leading, delivering to the
// fallback and the heartbeat point, stays within its connection budget (hbReplicaBudget: the
// itests' pool_max plus the lease connections), so the cluster admission adds up.
func TestHeartbeatReplicaConnections(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			p := newHBEnv(t, c, "")
			p.reserve(t, 1)
			s := p.start(t, replicaOpts{})
			defer stopQuiet(s)
			p.fallback(t, s.addr)
			p.hbPoint(t, s.addr)
			first := p.hb.WaitArrival(t, time.Time{}, 90*time.Second)
			p.hb.WaitArrival(t, first.At, 2*time.Minute)
			rs := p.conns.replicas()
			if r, ok := rs["hb1"]; !ok || r[1] != hbLeaseConns {
				t.Errorf("replica hb1 peaks %v, want its %d lease connections seen", rs, hbLeaseConns)
			}
		})
	}
}
