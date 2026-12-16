//go:build itest

package eval_test

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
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

// countingStore records the start of every TryAcquire and pool Release of a lease store.
type countingStore struct {
	lease.Store
	mu       sync.Mutex
	acquires []time.Time
	releases []time.Time
}

// Release is the release of a lease held without a term (the yield's).
func (s *countingStore) Release(ctx context.Context, key string, holder uuid.UUID) (bool, error) {
	s.mu.Lock()
	s.releases = append(s.releases, time.Now())
	s.mu.Unlock()
	return s.Store.Release(ctx, key, holder)
}

// firstRelease is the start of the first pool Release (zero: none).
func (s *countingStore) firstRelease() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.releases) == 0 {
		return time.Time{}
	}
	return s.releases[0]
}

func (s *countingStore) OpenLeaseConn(ctx context.Context) (lease.LeaseConn, error) {
	c, err := s.Store.OpenLeaseConn(ctx)
	if err != nil {
		return nil, err
	}
	return countingConn{c, s}, nil
}

func (s *countingStore) acquiresIn(from, to time.Time) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, a := range s.acquires {
		if !a.Before(from) && a.Before(to) {
			n++
		}
	}
	return n
}

type countingConn struct {
	lease.LeaseConn
	s *countingStore
}

func (c countingConn) TryAcquire(ctx context.Context, key string, holder uuid.UUID, ttl time.Duration) (core.AcquireResult, error) {
	c.s.mu.Lock()
	c.s.acquires = append(c.s.acquires, time.Now())
	c.s.mu.Unlock()
	return c.LeaseConn.TryAcquire(ctx, key, holder, ttl)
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
// for one TTL.
func TestYieldToReachableStandby(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, id := yieldEnv(t, c)
			rtA, rtB := newSwitchRT(), newSwitchRT()
			storeA := &countingStore{}
			a := e.start(t, nodeOpts{yield: yieldTimings(rtA), leaseStore: func(s lease.Store) lease.Store { storeA.Store = s; return storeA }})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			b := e.start(t, nodeOpts{yield: yieldTimings(rtB)})
			a.waitCommit(id, newest(id, 30*time.Second, base))
			waitFor(t, 10*time.Second, "B's fresh okAtMs", func() bool { return e.okAtFresh(b) })
			rtA.cut.Store(true)
			waitFor(t, 15*time.Second, "A yields", a.yieldedTerm)
			// The yield's release starts after the term ended; the hold-off counts from its end.
			waitFor(t, 2*time.Second, "A's release", func() bool { return !storeA.firstRelease().IsZero() })
			yieldAt := storeA.firstRelease()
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
			time.Sleep(time.Until(yieldAt.Add(itestParams.TTL)))
			if n := storeA.acquiresIn(yieldAt, yieldAt.Add(itestParams.TTL)); n != 0 {
				t.Errorf("A made %d acquire attempts within one TTL of its yield, want 0", n)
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
