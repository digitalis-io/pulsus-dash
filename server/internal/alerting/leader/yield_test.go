package leader_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// The yield watcher's tests (#593 §4.4).

var (
	peerB = uuid.MustParse("01938a3b-0000-7000-8000-0000000000b0")
	peerC = uuid.MustParse("01938a3b-0000-7000-8000-0000000000c0")
)

// attrLogs records log messages with their attributes.
type attrLogs struct {
	mu   sync.Mutex
	recs []attrRec
}

type attrRec struct {
	msg   string
	attrs map[string]any
}

func (h *attrLogs) Enabled(context.Context, slog.Level) bool { return true }
func (h *attrLogs) Handle(_ context.Context, r slog.Record) error {
	e := attrRec{msg: r.Message, attrs: map[string]any{}}
	r.Attrs(func(a slog.Attr) bool { e.attrs[a.Key] = a.Value.Any(); return true })
	h.mu.Lock()
	h.recs = append(h.recs, e)
	h.mu.Unlock()
	return nil
}
func (h *attrLogs) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *attrLogs) WithGroup(string) slog.Handler      { return h }

// count counts the records of msg whose attributes include kv.
func (h *attrLogs) count(msg string, kv ...string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
recs:
	for _, r := range h.recs {
		if r.msg != msg {
			continue
		}
		for i := 0; i+1 < len(kv); i += 2 {
			if v, _ := r.attrs[kv[i]].(string); v != kv[i+1] {
				continue recs
			}
		}
		n++
	}
	return n
}

// fakeYielder is the lease's Yield: it re-checks still() as the lease does under its mutex and
// accepts while it holds; the term goes on (the watcher's own gap is what the tests observe).
type fakeYielder struct {
	mu         sync.Mutex
	calls      int
	accepted   []time.Time
	successors []uuid.UUID
}

func (y *fakeYielder) Yield(_ core.Fence, successor uuid.UUID, still func() bool) bool {
	y.mu.Lock()
	defer y.mu.Unlock()
	y.calls++
	if !still() {
		return false
	}
	y.accepted = append(y.accepted, time.Now())
	y.successors = append(y.successors, successor)
	return true
}

func (y *fakeYielder) yields() []time.Time {
	y.mu.Lock()
	defer y.mu.Unlock()
	return append([]time.Time(nil), y.accepted...)
}

// fakePeers answers ReachablePeers with fn and counts the calls.
type fakePeers struct {
	n  atomic.Int32
	fn func(ctx context.Context) ([]uuid.UUID, error)
}

func (p *fakePeers) ReachablePeers(ctx context.Context, self uuid.UUID, live, fresh time.Duration) ([]uuid.UUID, error) {
	p.n.Add(1)
	return p.fn(ctx)
}

// partitioned is a Health on now that is partitioned from 61 s after it is made until 90 s.
func partitioned(now func() time.Time, advance func(time.Duration)) *pdbsource.Health {
	h := pdbsource.NewHealth(time.Minute, now)
	h.Record(pdbsource.OutcomeNoResponse)
	advance(30 * time.Second)
	h.Record(pdbsource.OutcomeNoResponse)
	advance(31 * time.Second)
	return h
}

func watcherCandidate(part leader.Partition, peers leader.PeersDB, log *attrLogs, p leader.YieldParams) *leader.Candidate {
	return leader.New(leader.Deps{Self: core.Member{Instance: uuid.MustParse("01938a3b-0000-7000-8000-000000000001")}, Partition: part, Peers: peers,
		Yield: p, Logger: slog.New(log)})
}

// runWatch runs c's watcher for fence 1 with y until the returned stop.
func runWatch(t *testing.T, c *leader.Candidate, y leader.Yielder) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); c.Watch(ctx, core.Fence{JobKey: core.JobAlertingLeader, Token: 1}, y) }()
	stop = sync.OnceFunc(func() { cancel(); <-done })
	t.Cleanup(stop)
	return stop
}

// TestYieldWatcher (issue scope 4, §11): partitioned with reachable peers, the watcher yields at
// once to the first (the freshest), then not again within MinGap (logging min_gap once), then
// again.
func TestYieldWatcher(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := partitioned(time.Now, time.Sleep)
		log := &attrLogs{}
		peers := &fakePeers{fn: func(context.Context) ([]uuid.UUID, error) { return []uuid.UUID{peerB, peerC}, nil }}
		c := watcherCandidate(h, peers, log, leader.YieldParams{Every: 10 * time.Millisecond, MinGap: time.Second})
		y := &fakeYielder{}
		start := time.Now()
		stop := runWatch(t, c, y)
		time.Sleep(50 * time.Millisecond)
		if ys := y.yields(); len(ys) != 1 || ys[0].Sub(start) > 50*time.Millisecond {
			t.Fatalf("yields %v, want one within 50 ms", ys)
		}
		if n := log.count("alerting_yield"); n != 1 {
			t.Errorf("%d alerting_yield logs, want 1", n)
		}
		time.Sleep(900 * time.Millisecond)
		if n := len(y.yields()); n != 1 {
			t.Errorf("%d yields within MinGap, want 1", n)
		}
		if n := log.count("alerting_yield_skipped", "reason", "min_gap"); n != 1 {
			t.Errorf("%d min_gap skips logged, want 1", n)
		}
		time.Sleep(100 * time.Millisecond)
		if ys := y.yields(); len(ys) != 2 || ys[1].Sub(ys[0]) < time.Second {
			t.Errorf("yields %v, want a second one MinGap after the first", ys)
		}
		y.mu.Lock()
		succ := append([]uuid.UUID(nil), y.successors...)
		y.mu.Unlock()
		for _, s := range succ {
			if s != peerB {
				t.Errorf("yield to %s, want the first peer %s", s, peerB)
			}
		}
		stop()
	})
}

// TestYieldRecheck (review r2 #6): PulsusDB answers while the peers are read: the lease's
// re-check refuses the yield; recovered is logged once and lastYield stays unset.
func TestYieldRecheck(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := partitioned(time.Now, time.Sleep)
		log := &attrLogs{}
		gate := make(chan struct{})
		peers := &fakePeers{fn: func(context.Context) ([]uuid.UUID, error) {
			<-gate
			return []uuid.UUID{peerB}, nil
		}}
		c := watcherCandidate(h, peers, log, leader.YieldParams{Every: 10 * time.Millisecond, MinGap: time.Second})
		y := &fakeYielder{}
		stop := runWatch(t, c, y)
		time.Sleep(20 * time.Millisecond)
		synctest.Wait()
		if peers.n.Load() != 1 {
			t.Fatalf("%d peer reads, want 1 (blocked)", peers.n.Load())
		}
		h.Reached(time.Now())
		close(gate)
		time.Sleep(200 * time.Millisecond)
		if n := len(y.yields()); n != 0 {
			t.Errorf("%d yields after an answer during the peer read, want 0", n)
		}
		if n := log.count("alerting_yield_skipped", "reason", "recovered"); n != 1 {
			t.Errorf("%d recovered skips logged, want 1", n)
		}
		if last := c.LastYield(); !last.IsZero() {
			t.Errorf("lastYield %v after a refused yield, want unset", last)
		}
		stop()
	})
}

// TestYieldRecheckHeaders (review r3 #7): a real alert query whose headers arrive while the peers
// are read, its body still blocked, refuses the yield: the headers count at receipt, so the
// lease's re-check sees the generation moved.
func TestYieldRecheckHeaders(t *testing.T) {
	var mu sync.Mutex
	now := time.UnixMilli(1767229200000)
	clock := func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	advance := func(d time.Duration) { mu.Lock(); now = now.Add(d); mu.Unlock() }
	h := partitioned(clock, advance)
	headers := make(chan struct{})
	release := make(chan struct{})
	reading := make(chan struct{}) // the watcher is reading the peers
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-reading:
		case <-time.After(5 * time.Second):
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(200)
		_ = http.NewResponseController(w).Flush()
		close(headers)
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(release) })
	org := core.OrgID(uuid.MustParse("01938a3b-0000-7000-8000-0000000000aa"))
	b := core.TenantBinding{OrgID: org, ID: uuid.New(), Slug: "demo", DatasourceURL: srv.URL, Kind: "pulsusdb"}
	s := rulespec.Rule{Title: "rule", OwnerTeam: "team", Kind: "threshold",
		Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: "sum(rate(x[5m]))"}},
		Condition: rulespec.Condition{Type: "threshold", Ref: ptrTo("A"), Op: ptrTo("above"), Value: ptrTo(0.0)},
		Interval:  "1m", For: "0", Severity: "SEV2"}
	cr, err := alertcore.FromSpec(&s)
	if err != nil {
		t.Fatal(err)
	}
	rule := &eval.Rule{Org: org, ID: uuid.New(), UID: "r-1", Version: 1, Spec: s, Core: cr, Interval: time.Minute, Binding: b.ID, Tenant: b}
	src := pdbsource.New(pdbsource.Options{PulsusDB: pulsusdb.New(pulsusdb.Options{}), Health: h})
	log := &attrLogs{}
	var once sync.Once
	peers := &fakePeers{fn: func(ctx context.Context) ([]uuid.UUID, error) {
		once.Do(func() { close(reading) })
		select {
		case <-headers:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		// The headers reach the client: its header hook ends the streak (at receipt, before the
		// body, which stays blocked).
		for _, failing := h.FailingSince(); failing && ctx.Err() == nil; _, failing = h.FailingSince() {
			time.Sleep(time.Millisecond)
		}
		return []uuid.UUID{peerB}, nil
	}}
	c := watcherCandidate(h, peers, log, leader.YieldParams{Every: 10 * time.Millisecond, MinGap: time.Minute})
	y := &fakeYielder{}
	stop := runWatch(t, c, y)
	defer stop()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evalDone := make(chan struct{})
	go func() {
		defer close(evalDone)
		_, _ = src.Eval(ctx, rule, time.UnixMilli(1767229200000))
	}()
	select {
	case <-headers:
	case <-time.After(5 * time.Second):
		t.Fatal("the query never reached the upstream")
	}
	time.Sleep(200 * time.Millisecond)
	select {
	case <-evalDone:
		t.Fatal("the query returned while its body was blocked")
	default:
	}
	if n := len(y.yields()); n != 0 {
		t.Errorf("%d yields while the answer's body is still blocked, want 0", n)
	}
	if n := log.count("alerting_yield_skipped", "reason", "recovered"); n != 1 {
		t.Errorf("%d recovered skips logged, want 1", n)
	}
	cancel()
	<-evalDone
}

func ptrTo[T any](v T) *T { return &v }

// TestYieldWatcherSkips (issue scope 5): not partitioned, no peer is read; no peer, or the peers
// unreadable, never yields, and each reason is logged once per streak.
func TestYieldWatcherSkips(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := pdbsource.NewHealth(time.Minute, time.Now)
		log := &attrLogs{}
		peers := &fakePeers{fn: func(context.Context) ([]uuid.UUID, error) { return nil, nil }}
		c := watcherCandidate(h, peers, log, leader.YieldParams{Every: 10 * time.Millisecond})
		y := &fakeYielder{}
		stop := runWatch(t, c, y)
		time.Sleep(200 * time.Millisecond)
		if n := peers.n.Load(); n != 0 {
			t.Errorf("%d peer reads while not partitioned, want 0", n)
		}
		stop()
	})
	synctest.Test(t, func(t *testing.T) {
		h := partitioned(time.Now, time.Sleep)
		log := &attrLogs{}
		peers := &fakePeers{fn: func(context.Context) ([]uuid.UUID, error) { return nil, nil }}
		c := watcherCandidate(h, peers, log, leader.YieldParams{Every: 10 * time.Millisecond})
		y := &fakeYielder{}
		stop := runWatch(t, c, y)
		time.Sleep(205 * time.Millisecond)
		stop()
		if n := peers.n.Load(); n < 20 {
			t.Errorf("%d checks in 205 ms, want ≥ 20", n)
		}
		if n := log.count("alerting_yield_skipped", "reason", "no_peer"); n != 1 {
			t.Errorf("%d no_peer skips logged, want 1", n)
		}
		if y.calls != 0 {
			t.Errorf("%d yields asked without a peer, want 0", y.calls)
		}
	})
	synctest.Test(t, func(t *testing.T) {
		h := partitioned(time.Now, time.Sleep)
		log := &attrLogs{}
		peers := &fakePeers{fn: func(context.Context) ([]uuid.UUID, error) { return nil, errors.New("store: down") }}
		c := watcherCandidate(h, peers, log, leader.YieldParams{Every: 10 * time.Millisecond})
		y := &fakeYielder{}
		stop := runWatch(t, c, y)
		time.Sleep(205 * time.Millisecond)
		stop()
		if n := peers.n.Load(); n < 20 {
			t.Errorf("%d checks in 205 ms, want ≥ 20", n)
		}
		if n := log.count("alerting_yield_skipped", "reason", "peers_unreadable"); n != 1 {
			t.Errorf("%d peers_unreadable skips logged, want 1", n)
		}
		if y.calls != 0 {
			t.Errorf("%d yields asked with the peers unreadable, want 0", y.calls)
		}
	})
}
