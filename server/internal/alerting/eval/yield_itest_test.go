//go:build itest

package eval_test

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:alerting-pulsusdb-yield (#593, ENT-029, ADR-0073 §8): the leader yields to a standby only
// when it alone has lost PulsusDB. Two nodes reach one PulsusDB stand-in through their own
// switchable transports: a cut transport fails every dial, as a partition does.

// switchRT fails every request with a dial error while cut.
type switchRT struct {
	cut   atomic.Bool
	inner *http.Transport
}

func newSwitchRT() *switchRT { return &switchRT{inner: &http.Transport{}} }

func (s *switchRT) RoundTrip(r *http.Request) (*http.Response, error) {
	if s.cut.Load() {
		return nil, &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("partitioned")}
	}
	return s.inner.RoundTrip(r)
}

// countingStore records every TryAcquire (its start, end and result) and every YieldLease of a
// lease store; before, when set, runs ahead of each TryAcquire (it may block it).
type countingStore struct {
	lease.Store
	before func()

	mu        sync.Mutex
	acquires  []acquireRec
	yields    []time.Time
	committed []time.Time // when each YieldLease that handed the lease over returned
}

// acquireRec is one TryAcquire: its start, end and result.
type acquireRec struct {
	start, end time.Time
	acquired   bool
	err        error
}

// YieldLease records the yield's start.
func (s *countingStore) YieldLease(ctx context.Context, f core.Fence, successor uuid.UUID, ttl time.Duration) (bool, error) {
	s.mu.Lock()
	s.yields = append(s.yields, time.Now())
	s.mu.Unlock()
	ok, err := s.Store.YieldLease(ctx, f, successor, ttl)
	if ok && err == nil {
		s.mu.Lock()
		s.committed = append(s.committed, time.Now())
		s.mu.Unlock()
	}
	return ok, err
}

// firstCommitted is when the first handoff's transaction had committed (zero: none).
func (s *countingStore) firstCommitted() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.committed) == 0 {
		return time.Time{}
	}
	return s.committed[0]
}

// firstYield is the start of the first YieldLease (zero: none).
func (s *countingStore) firstYield() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.yields) == 0 {
		return time.Time{}
	}
	return s.yields[0]
}

func (s *countingStore) OpenLeaseConn(ctx context.Context) (lease.LeaseConn, error) {
	c, err := s.Store.OpenLeaseConn(ctx)
	if err != nil {
		return nil, err
	}
	return countingConn{c, s}, nil
}

// acquiresIn are the TryAcquires started in [from, to).
func (s *countingStore) acquiresIn(from, to time.Time) []acquireRec {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []acquireRec
	for _, a := range s.acquires {
		if !a.start.Before(from) && a.start.Before(to) {
			out = append(out, a)
		}
	}
	return out
}

type countingConn struct {
	lease.LeaseConn
	s *countingStore
}

func (c countingConn) TryAcquire(ctx context.Context, key string, holder uuid.UUID, ttl time.Duration) (core.AcquireResult, error) {
	if c.s.before != nil {
		c.s.before()
	}
	start := time.Now()
	res, err := c.LeaseConn.TryAcquire(ctx, key, holder, ttl)
	c.s.mu.Lock()
	c.s.acquires = append(c.s.acquires, acquireRec{start: start, end: time.Now(), acquired: res.Acquired, err: err})
	c.s.mu.Unlock()
	return res, err
}

// counted is a nodeOpts.leaseStore that wraps the lease store in s.
func counted(s *countingStore) func(lease.Store) lease.Store {
	return func(inner lease.Store) lease.Store { s.Store = inner; return s }
}

// yieldPDB is the PulsusDB stand-in: every instant query answers one sample at its time; metadata
// and runtimeinfo answer.
func yieldPDB(t *testing.T) *httptest.Server {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/query":
			s, _ := strconv.ParseFloat(r.Form.Get("time"), 64)
			at := time.UnixMilli(int64(s * 1000))
			_, _ = w.Write([]byte(vector(at, sample{map[string]string{"job": "a"}, 1})))
		case "/api/v1/metadata":
			_, _ = w.Write([]byte(`{"status":"success","data":{}}`))
		case "/api/v1/status/runtimeinfo":
			_, _ = w.Write([]byte(`{"status":"success","data":{"rollupLevels":[]}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

// yieldTimings: window 3 s, probe and heartbeat 500 ms, watcher 200 ms, Live 3 s, Fresh 2 s,
// MinGap 60 s.
func yieldTimings(rt http.RoundTripper) *yieldOpts {
	return &yieldOpts{transport: rt, window: 3 * time.Second, probe: 500 * time.Millisecond, heartbeat: 500 * time.Millisecond,
		params: leader.YieldParams{Every: 200 * time.Millisecond, MinGap: time.Minute, Live: 3 * time.Second, Fresh: 2 * time.Second}}
}

// yieldEnv is an environment whose binding points at the stand-in, with one 30 s rule.
func yieldEnv(t *testing.T, c storetest.Cluster) (*ienv, uuid.UUID) {
	e := newIEnv(t, c)
	srv := yieldPDB(t)
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE tenant_bindings SET datasource_url = $1", srv.URL)
	return e, e.createRule(t, defaultSpec())
}

// okAtFresh reports whether n's members row has an okAtMs within 1 s of Postgres now.
func (e *ienv) okAtFresh(n *node) bool {
	return e.q(`SELECT coalesce((SELECT (stats #>> '{pulsusdb,okAtMs}')::numeric >= extract(epoch FROM now()) * 1000 - 1000
		FROM members WHERE instance = $1), false)::text`, n.self.Instance) == "true"
}

// yields counts n's alerting_yield logs; yieldedTerm reports a term ended with reason yielded.
func (n *node) yields() int { return n.log.count("alerting_yield") }

func (n *node) yieldedTerm() bool {
	for _, r := range n.log.find("alerting_leadership") {
		if r.attrs["reason"] == "yielded" {
			return true
		}
	}
	return false
}

// TestYieldToReachableStandby (issue AC 1, ENT-029): the leader alone loses PulsusDB; it yields,
// the standby leads within 2 s and commits the next tick ok; the yielder makes no acquire attempt
// for 2·TTL.
func TestYieldToReachableStandby(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, id := yieldEnv(t, c)
			rtA, rtB := newSwitchRT(), newSwitchRT()
			storeA := &countingStore{}
			a := e.start(t, nodeOpts{yield: yieldTimings(rtA), leaseStore: counted(storeA)})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			b := e.start(t, nodeOpts{yield: yieldTimings(rtB)})
			a.waitCommit(id, newest(id, 30*time.Second, base))
			waitFor(t, 10*time.Second, "B's fresh okAtMs", func() bool { return e.okAtFresh(b) })
			rtA.cut.Store(true)
			waitFor(t, 15*time.Second, "A yields", a.yieldedTerm)
			// The yield statement starts after the term ended; the hold-off counts from its end.
			waitFor(t, 2*time.Second, "A's yield statement", func() bool { return !storeA.firstYield().IsZero() })
			yieldAt := storeA.firstYield()
			if a.leading() {
				t.Error("A leads after its term yielded")
			}
			d := waitFor(t, 2*time.Second, "B leads", b.leading)
			t.Logf("B led %v after A yielded", d)
			next := base.Add(30 * time.Second)
			e.clock.Set(next.Add(time.Second))
			b.waitCommit(id, newest(id, 30*time.Second, next.Add(time.Second)))
			if s := e.lastStatus(id); s != "ok" {
				t.Errorf("the tick on B: status %q, want ok", s)
			}
			time.Sleep(time.Until(yieldAt.Add(2 * itestParams.TTL)))
			if n := len(storeA.acquiresIn(yieldAt, yieldAt.Add(2*itestParams.TTL))); n != 0 {
				t.Errorf("A made %d acquire attempts within 2·TTL of its yield, want 0", n)
			}
			if n := a.yields(); n != 1 {
				t.Errorf("%d alerting_yield logs on A, want 1", n)
			}
		})
	}
}

// TestSingleReplicaNeverYields (issue AC 1, ADR-0073 §10): alone and partitioned, the leader keeps
// its term (no_peer, once) and fails its ticks.
func TestSingleReplicaNeverYields(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, id := yieldEnv(t, c)
			rt := newSwitchRT()
			a := e.start(t, nodeOpts{yield: yieldTimings(rt)})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			a.waitCommit(id, newest(id, 30*time.Second, base))
			f, _ := a.l.Current()
			rt.cut.Store(true)
			time.Sleep(15 * time.Second)
			if a.yieldedTerm() || a.yields() != 0 {
				t.Error("a single replica yielded")
			}
			if n := a.log.count("alerting_yield_skipped"); n != 1 {
				t.Errorf("%d alerting_yield_skipped logs, want 1 (no_peer)", n)
			}
			if g, ok := a.l.Current(); !ok || g != f {
				t.Errorf("term %+v (%v), want the token kept: %+v", g, ok, f)
			}
			next := base.Add(30 * time.Second)
			e.clock.Set(next.Add(time.Second))
			a.waitCommit(id, newest(id, 30*time.Second, next.Add(time.Second)))
			if s := e.lastStatus(id); s != "error" {
				t.Errorf("the partitioned tick: status %q, want error", s)
			}
		})
	}
}

// TestStaleProbeNeverYields (issue AC 1): a standby whose own answer is stale is no peer; once it
// answers again and heartbeats, the partitioned leader yields to it.
func TestStaleProbeNeverYields(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, _ := yieldEnv(t, c)
			rtA, rtB := newSwitchRT(), newSwitchRT()
			a := e.start(t, nodeOpts{yield: yieldTimings(rtA)})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			b := e.start(t, nodeOpts{yield: yieldTimings(rtB)})
			waitFor(t, 10*time.Second, "B's fresh okAtMs", func() bool { return e.okAtFresh(b) })
			rtA.cut.Store(true)
			rtB.cut.Store(true)
			waitFor(t, 10*time.Second, "B's okAtMs stale", func() bool {
				return e.q(`SELECT coalesce((SELECT (stats #>> '{pulsusdb,okAtMs}')::numeric < extract(epoch FROM now()) * 1000 - 2000
					FROM members WHERE instance = $1), false)::text`, b.self.Instance) == "true"
			})
			waitFor(t, 10*time.Second, "A partitioned", func() bool { _, _, ok := a.health.Partitioned(); return ok })
			time.Sleep(2 * time.Second)
			if a.yieldedTerm() || !a.leading() {
				t.Fatal("A yielded to a standby with a stale answer")
			}
			if n := a.log.count("alerting_yield_skipped"); n != 1 {
				t.Errorf("%d alerting_yield_skipped logs while B is stale, want 1 (no_peer)", n)
			}
			rtB.cut.Store(false)
			waitFor(t, 10*time.Second, "A yields", a.yieldedTerm)
			waitFor(t, 2*time.Second, "B leads", b.leading)
			if n := a.yields(); n != 1 {
				t.Errorf("%d alerting_yield logs on A, want 1", n)
			}
		})
	}
}

// TestOkAtIsPostgresTime (issue scope 2): okAtMs is in Postgres time: within the probe and
// heartbeat intervals of Postgres now, never ahead of it.
func TestOkAtIsPostgresTime(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, _ := yieldEnv(t, c)
			a := e.start(t, nodeOpts{yield: yieldTimings(newSwitchRT())})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			b := e.start(t, nodeOpts{yield: yieldTimings(newSwitchRT())})
			waitFor(t, 10*time.Second, "B's okAtMs", func() bool {
				return e.q(`SELECT coalesce((SELECT stats #> '{pulsusdb,okAtMs}' IS NOT NULL FROM members WHERE instance = $1), false)::text`,
					b.self.Instance) == "true"
			})
			rows := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT (stats #>> '{pulsusdb,okAtMs}')::bigint::text,
				(extract(epoch FROM now()) * 1000)::bigint::text FROM members WHERE instance = $1`, b.self.Instance)
			okAt, _ := strconv.ParseInt(rows[0][0], 10, 64)
			pgNow, _ := strconv.ParseInt(rows[0][1], 10, 64)
			if okAt < pgNow-1500 || okAt > pgNow+100 {
				t.Errorf("okAtMs %d, Postgres now %d: want within [now − 1.5 s, now + 100 ms]", okAt, pgNow)
			}
		})
	}
}

// successor reads the lease row's named successor ("" when none).
func (e *ienv) successor() string {
	return e.q("SELECT coalesce(successor::text, '') FROM job_leases WHERE job_key = 'alerting/leader'")
}

// holder reads the lease row's holder.
func (e *ienv) holder() string {
	return e.q("SELECT holder::text FROM job_leases WHERE job_key = 'alerting/leader'")
}

// handoffUntil reads the lease row's handoff_until (zero when NULL).
func (e *ienv) handoffUntil(t *testing.T) time.Time {
	ms := e.n(t, "SELECT coalesce(floor(extract(epoch FROM handoff_until) * 1000)::bigint, 0) FROM job_leases WHERE job_key = 'alerting/leader'")
	if ms == 0 {
		return time.Time{}
	}
	return time.UnixMilli(int64(ms))
}

// okAtStale reports whether n's okAtMs is more than 2 s old by the Postgres clock (or absent).
func (e *ienv) okAtStale(n *node) bool {
	return e.q(`SELECT coalesce((SELECT (stats #>> '{pulsusdb,okAtMs}')::numeric < extract(epoch FROM now()) * 1000 - 2000
		FROM members WHERE instance = $1), true)::text`, n.self.Instance) == "true"
}

// TestYieldPastPartitionedStandby (code r1 #1, ENT-029): with a partitioned standby B and a
// reachable standby C, the leader names C; B's attempts during the handoff are barred, C leads
// within 2 s and commits the next tick ok, and B never leads within 2·TTL.
func TestYieldPastPartitionedStandby(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, id := yieldEnv(t, c)
			rtA, rtB, rtC := newSwitchRT(), newSwitchRT(), newSwitchRT()
			storeA, storeB := &countingStore{}, &countingStore{}
			a := e.start(t, nodeOpts{yield: yieldTimings(rtA), leaseStore: counted(storeA)})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			b := e.start(t, nodeOpts{yield: yieldTimings(rtB), leaseStore: counted(storeB)})
			cn := e.start(t, nodeOpts{yield: yieldTimings(rtC)})
			a.waitCommit(id, newest(id, 30*time.Second, base))
			waitFor(t, 10*time.Second, "C's fresh okAtMs", func() bool { return e.okAtFresh(cn) })
			rtB.cut.Store(true)
			waitFor(t, 10*time.Second, "B's okAtMs stale", func() bool { return e.okAtStale(b) })
			rtA.cut.Store(true)
			waitFor(t, 15*time.Second, "A's yield statement", func() bool { return !storeA.firstYield().IsZero() })
			yieldAt := storeA.firstYield()
			waitFor(t, 2*time.Second, "C leads", cn.leading)
			t.Logf("C led %v after A's yield", time.Since(yieldAt))
			for _, r := range a.log.find("alerting_yield") {
				if r.attrs["peer"] != cn.self.Instance.String() {
					t.Errorf("A yielded to %v, want C %s", r.attrs["peer"], cn.self.Instance)
				}
			}
			barred := storeB.acquiresIn(yieldAt, yieldAt.Add(itestParams.TTL))
			if len(barred) == 0 {
				t.Error("B made no acquire attempt during the handoff (its NOTIFY)")
			}
			for _, r := range barred {
				if r.acquired || r.err != nil {
					t.Errorf("B's attempt during the handoff: acquired %v, err %v; want barred", r.acquired, r.err)
				}
			}
			next := base.Add(30 * time.Second)
			e.clock.Set(next.Add(time.Second))
			cn.waitCommit(id, newest(id, 30*time.Second, next.Add(time.Second)))
			if s := e.lastStatus(id); s != "ok" {
				t.Errorf("the tick on C: status %q, want ok", s)
			}
			for time.Since(yieldAt) < 2*itestParams.TTL {
				if b.leading() {
					t.Fatal("the partitioned standby B leads")
				}
				time.Sleep(50 * time.Millisecond)
			}
		})
	}
}

// diePeers is A's PeersDB: before its first answer it crashes the node of the first peer (its
// Run and heartbeat end, no release), so A yields to a dead successor.
type diePeers struct {
	inner leader.PeersDB
	nodes func() map[uuid.UUID]*node
	once  sync.Once
	dead  atomic.Value // uuid.UUID
}

func (p *diePeers) ReachablePeers(ctx context.Context, self uuid.UUID, live, fresh time.Duration) ([]uuid.UUID, error) {
	peers, err := p.inner.ReachablePeers(ctx, self, live, fresh)
	if err == nil && len(peers) > 0 {
		p.once.Do(func() {
			if n := p.nodes()[peers[0]]; n != nil {
				n.crash()
				p.dead.Store(peers[0])
			}
		})
	}
	return peers, err
}

// TestHandoffSuccessorDies (#593 §11.2, D9): the named successor dies before it acquires: nobody
// acquires before handoff_until; then the other standby leads within 2 s of it and commits the
// next tick ok; the yielder makes no attempt for 2·TTL.
func TestHandoffSuccessorDies(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, id := yieldEnv(t, c)
			rtA := newSwitchRT()
			storeA := &countingStore{}
			var mu sync.Mutex
			nodes := map[uuid.UUID]*node{}
			dp := &diePeers{nodes: func() map[uuid.UUID]*node { mu.Lock(); defer mu.Unlock(); return nodes }}
			a := e.start(t, nodeOpts{yield: yieldTimings(rtA), leaseStore: counted(storeA),
				peers: func(inner leader.PeersDB) leader.PeersDB { dp.inner = inner; return dp }})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			b := e.start(t, nodeOpts{yield: yieldTimings(newSwitchRT())})
			cn := e.start(t, nodeOpts{yield: yieldTimings(newSwitchRT())})
			mu.Lock()
			nodes[b.self.Instance], nodes[cn.self.Instance] = b, cn
			mu.Unlock()
			a.waitCommit(id, newest(id, 30*time.Second, base))
			waitFor(t, 10*time.Second, "fresh standbys", func() bool { return e.okAtFresh(b) && e.okAtFresh(cn) })
			rtA.cut.Store(true)
			waitFor(t, 15*time.Second, "A's yield statement", func() bool { return !storeA.firstYield().IsZero() })
			yieldAt := storeA.firstYield()
			dead, _ := dp.dead.Load().(uuid.UUID)
			other := b
			if dead == b.self.Instance {
				other = cn
			}
			// The statement was recorded at its start: wait for its commit.
			waitFor(t, 2*time.Second, "the handoff committed", func() bool { return e.successor() != "" })
			if e.successor() != dead.String() {
				t.Fatalf("successor %s, want the dead node %s", e.successor(), dead)
			}
			until := e.handoffUntil(t)
			for time.Now().Before(until.Add(-100 * time.Millisecond)) {
				if h := e.holder(); h != a.self.Instance.String() {
					t.Fatalf("holder %s before handoff_until", h)
				}
				time.Sleep(50 * time.Millisecond)
			}
			waitFor(t, 3*time.Second, "the other standby leads", other.leading)
			if d := time.Since(until); d > 2*time.Second {
				t.Errorf("the other standby led %v after handoff_until, want ≤ 2 s", d)
			}
			next := base.Add(30 * time.Second)
			e.clock.Set(next.Add(time.Second))
			other.waitCommit(id, newest(id, 30*time.Second, next.Add(time.Second)))
			if s := e.lastStatus(id); s != "ok" {
				t.Errorf("the tick on the other standby: status %q, want ok", s)
			}
			time.Sleep(time.Until(yieldAt.Add(2 * itestParams.TTL)))
			if n := len(storeA.acquiresIn(yieldAt, yieldAt.Add(2*itestParams.TTL))); n != 0 {
				t.Errorf("A made %d acquire attempts within 2·TTL of its yield, want 0", n)
			}
		})
	}
}

// TestMixedVersionHandoff (#593 plan r7, r8 #1): a schema-37 candidate O, cut off from PulsusDB
// and sending the previous release's acquire every 20 ms once A leads, never wins a handoff: B's
// first attempt after the yield waits until O completed one, O's attempts (against A's live lease,
// then in the handoff) are all not acquired without an error, and B leads and commits the next
// tick ok. Two runs: O's members heartbeat stale (absent), then live (an older binary writes no
// okAtMs).
func TestMixedVersionHandoff(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, live := range []bool{false, true} {
			name := c.Name + "/beat-stale"
			if live {
				name = c.Name + "/beat-live"
			}
			t.Run(name, func(t *testing.T) { mixedVersionHandoff(t, c, live) })
		}
	}
}

func mixedVersionHandoff(t *testing.T, c storetest.Cluster, live bool) {
	e, id := yieldEnv(t, c)
	ctx, cancel := context.WithCancel(itestCtx(t))
	defer cancel()
	// O's own connection, used by its goroutine only.
	oconn := storetest.OpenSession(t, e.tdb.AppURL)
	holderO := uuid.New()
	type oRec struct {
		start, end time.Time
		acquired   bool
		err        error
	}
	var omu sync.Mutex
	var orecs []oRec
	oAfter := func(at time.Time) []oRec {
		omu.Lock()
		defer omu.Unlock()
		var out []oRec
		for _, r := range orecs {
			if !r.start.Before(at) {
				out = append(out, r)
			}
		}
		return out
	}
	// oGo starts O's loop.
	oGo, oDone := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(oDone)
		select {
		case <-ctx.Done():
			return
		case <-oGo:
		}
		tk := time.NewTicker(20 * time.Millisecond)
		defer tk.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tk.C:
			}
			start := time.Now()
			// The schema-37 statement, its acquired column read as text (the session scans text).
			rows, err := oconn.Rows(strings.Replace(schema37Acquire, "::bool AS acquired", "::bool::text AS acquired", 1),
				core.JobAlertingLeader, holderO, int64(6000))
			if ctx.Err() != nil {
				return
			}
			acquired := false
			if err == nil && len(rows) != 1 {
				err = fmt.Errorf("%d result rows, want 1", len(rows))
			}
			if err == nil {
				acquired = rows[0][0] == "true"
			}
			omu.Lock()
			orecs = append(orecs, oRec{start, time.Now(), acquired, err})
			omu.Unlock()
			if live {
				_, _ = oconn.Rows(`INSERT INTO members (instance, name, roles, version, started_at, heartbeat)
					VALUES ($1, 'old', '{all}', 'schema-37', now(), now())
					ON CONFLICT (instance) DO UPDATE SET heartbeat = now()`, holderO)
			}
		}
	}()
	defer func() { cancel(); <-oDone }()

	rtA := newSwitchRT()
	storeA, storeB := &countingStore{}, &countingStore{}
	// B's first attempt after A's handoff committed waits until O completed one that started after
	// the commit (≤ 5 s): that attempt ran against the handoff, not the live lease.
	storeB.before = func() {
		y := storeA.firstCommitted()
		if y.IsZero() {
			return
		}
		deadline := time.Now().Add(5 * time.Second)
		for len(oAfter(y)) == 0 && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
	}
	// O starts once A leads (#743): an older binary may lead a free lease (a roll's first holder
	// is any binary), and a 20 ms poll that took it before A's start also takes it at its expiry,
	// so the run would test that race, not the handoff. Its first attempt meets A's live lease.
	a := e.start(t, nodeOpts{yield: yieldTimings(rtA), leaseStore: counted(storeA)})
	waitFor(t, 10*time.Second, "A leads", a.leading)
	close(oGo)
	waitFor(t, 5*time.Second, "O's first attempt", func() bool { return len(oAfter(time.Time{})) > 0 })
	b := e.start(t, nodeOpts{yield: yieldTimings(newSwitchRT()), leaseStore: counted(storeB)})
	a.waitCommit(id, newest(id, 30*time.Second, base))
	waitFor(t, 10*time.Second, "B's fresh okAtMs", func() bool { return e.okAtFresh(b) })
	rtA.cut.Store(true)
	waitFor(t, 15*time.Second, "A's committed handoff", func() bool { return !storeA.firstCommitted().IsZero() })
	yieldAt := storeA.firstCommitted()
	waitFor(t, 7*time.Second, "B leads", b.leading)
	if s := e.successor(); s != "" {
		t.Errorf("successor %q after B's acquisition, want cleared", s)
	}
	var bFirst time.Time
	for _, r := range storeB.acquiresIn(yieldAt, time.Now()) {
		if r.acquired {
			bFirst = r.end
			break
		}
	}
	inWindow := 0
	for _, r := range oAfter(time.Time{}) {
		if r.err != nil || r.acquired {
			t.Errorf("O's schema-37 attempt at %v: acquired %v, err %v; want barred, no error", r.start.Sub(yieldAt), r.acquired, r.err)
		}
		if !r.start.Before(yieldAt) && r.end.Before(bFirst) {
			inWindow++
		}
	}
	if inWindow == 0 {
		t.Error("no O attempt completed in the handoff before B's acquisition")
	}
	next := base.Add(30 * time.Second)
	e.clock.Set(next.Add(time.Second))
	b.waitCommit(id, newest(id, 30*time.Second, next.Add(time.Second)))
	if s := e.lastStatus(id); s != "ok" {
		t.Errorf("the tick on B: status %q, want ok", s)
	}
	if h := e.holder(); h == holderO.String() {
		t.Error("O leads")
	}
}

// schema37Acquire is TryAcquireLease as schema 37 shipped it (a binary of the previous release in
// a roll), reduced to its acquired column.
const schema37Acquire = `WITH acq AS (UPDATE job_leases SET holder = $2, fencing = fencing + 1, acquired_at = now(),
         renewed_at = now(), expires_at = now() + $3::bigint * interval '1 millisecond'
   WHERE job_leases.job_key = $1 AND expires_at <= now() RETURNING holder, fencing, acquired_at, expires_at)
SELECT (a.fencing IS NOT NULL OR (l.holder = $2 AND l.expires_at > now()))::bool AS acquired
  FROM job_leases l LEFT JOIN acq a ON true WHERE l.job_key = $1`
