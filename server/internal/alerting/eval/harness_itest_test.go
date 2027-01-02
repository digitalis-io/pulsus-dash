//go:build itest

package eval_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The evaluator's itests: real Postgres (PG 15 and 16), real lease and candidate, the evaluator's
// Postgres clock replaced by fakeClock so ticks are driven by the test.

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// fakeClock is a settable Postgres clock.
type fakeClock struct {
	mu   sync.Mutex
	t    time.Time
	real bool
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.real {
		return time.Now()
	}
	return c.t
}

// Real makes the clock the wall clock (#645: the heartbeat itests run in real time).
func (c *fakeClock) Real() {
	c.mu.Lock()
	c.real = true
	c.mu.Unlock()
}

func (c *fakeClock) Set(t time.Time) {
	c.mu.Lock()
	c.t = t
	c.mu.Unlock()
}

// ienv is a migrated database with the rule service and the shared fake clock.
type ienv struct {
	tdb     *storetest.TestDB
	app     *store.Db
	svc     *rules.Service
	org     core.OrgID
	super   *storetest.Session
	clock   *fakeClock
	binding uuid.UUID
}

// base is the start of every itest's clock: 10:10 UTC on the day after the current UTC day, 10 min
// into an hour so short runs stay in one hour. It follows the real date because the alerting
// partitions are created from Postgres's real now() (today and 7 days ahead): a fixed date leaves
// the commits without a partition once the date passes, and tomorrow stays inside the window
// even when a run crosses midnight.
var base = func() time.Time {
	y, m, d := time.Now().UTC().Date()
	return time.Date(y, m, d+1, 10, 10, 0, 0, time.UTC)
}()

func newIEnv(t *testing.T, c storetest.Cluster) *ienv {
	t.Helper()
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	app, err := store.Open(itestCtx(t), tdb.AppURL, 8)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(app.Close)
	st, err := app.InstallState(itestCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	e := &ienv{tdb: tdb, app: app, svc: rules.New(app, nil), org: st.BootstrapOrg, super: storetest.OpenSession(t, tdb.SuperURL),
		clock: &fakeClock{t: base}}
	e.binding = uuid.MustParse(e.super.String("SELECT id::text FROM tenant_bindings"))
	return e
}

func (e *ienv) rc() *core.RequestCtx {
	return &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-eval", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
}

// createRule saves spec through the rule service and returns the rule's id.
func (e *ienv) createRule(t *testing.T, spec rulespec.Rule) uuid.UUID {
	t.Helper()
	b, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	r, err := e.svc.CreateRule(itestCtx(t), e.rc(), b)
	if err != nil {
		t.Fatalf("create rule: %v", err)
	}
	return uuid.MustParse(e.super.String("SELECT id::text FROM alert_rules WHERE uid = $1", r.UID))
}

// saveRule saves spec as the rule's next version through the rule service.
func (e *ienv) saveRule(t *testing.T, id uuid.UUID, spec rulespec.Rule) {
	t.Helper()
	uid := e.super.String("SELECT uid FROM alert_rules WHERE id = $1", id)
	etag, _ := strconv.ParseInt(e.super.String("SELECT etag::text FROM alert_rules WHERE id = $1", id), 10, 64)
	b, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.SaveRule(itestCtx(t), e.rc(), uid, etag, b); err != nil {
		t.Fatalf("save rule: %v", err)
	}
}

// rawVersion writes spec as the rule's next version directly (no validation), notifying or not.
func (e *ienv) rawVersion(t *testing.T, id uuid.UUID, spec rulespec.Rule, notify bool) {
	t.Helper()
	canon, err := rulespec.Canonical(spec)
	if err != nil {
		t.Fatal(err)
	}
	storetest.OrgExec(t, e.tdb.OwnerURL, e.org, `WITH h AS (UPDATE alert_rules SET head_version = head_version + 1, etag = etag + 1, kind = $3
		WHERE id = $1 RETURNING org_id, id, head_version)
		INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
		SELECT org_id, id, head_version, $2::jsonb, 1, sha256(convert_to($2::jsonb::text, 'UTF8')), 'local', 'api' FROM h`, id, string(canon), spec.Kind)
	if notify {
		storetest.Exec(t, e.tdb.SuperURL, "SELECT pg_notify('dash_alerting_rules', $1)", e.org.String()+":"+id.String())
	}
}

// deleteBinding removes the organisation's only binding; restoreBinding adds it back with a new id.
func (e *ienv) deleteBinding(t *testing.T) {
	storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM tenant_bindings")
}

func (e *ienv) restoreBinding(t *testing.T) {
	storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO tenant_bindings (org_id, id, slug, datasource_url) VALUES ($1, gen_random_uuid(), 'default', 'http://localhost:9')", uuid.UUID(e.org))
}

type nodeOpts struct {
	params       lease.Params
	src          *evaltest.FakeSource
	source       eval.QuerySource // replaces src (the PulsusDB source of #570)
	workers      int
	queryTimeout time.Duration
	refresh      time.Duration
	fenced       func(leader.FencedDB) leader.FencedDB
	reader       func(eval.Reader) eval.Reader
	// yield runs the production PulsusDB source with the partition yield (#593): its health window,
	// the prober and the watcher, over transport. It replaces source and src.
	yield *yieldOpts
	// leaseStore wraps the lease's store (the tests count its calls).
	leaseStore func(lease.Store) lease.Store
	// peers wraps the candidate's PeersDB (with yield).
	peers func(leader.PeersDB) leader.PeersDB
}

// yieldOpts are a node's PulsusDB partition yield (#593) at test timings.
type yieldOpts struct {
	transport                http.RoundTripper // both PulsusDB classes
	window, probe, heartbeat time.Duration
	params                   leader.YieldParams
}

// itestParams is a short lease: ttl 6 s, renew 1 s, poll 500 ms (a TTL at the 3 s deadline margin
// would step down at once).
var itestParams = lease.Params{TTL: 6 * time.Second, Renew: time.Second, Poll: 500 * time.Millisecond}

// node is one serve process's alerting: its own pool, lease, candidate and evaluator.
type node struct {
	t      *testing.T
	db     *store.Db
	ev     *eval.Evaluator
	l      *lease.Lease
	cand   *leader.Candidate
	self   core.Member
	src    *evaltest.FakeSource
	log    *logRec
	health *pdbsource.Health // with nodeOpts.yield
	prober *pdbsource.Prober // with nodeOpts.yield
	cancel context.CancelFunc
	done   chan struct{}
	once   sync.Once

	mu      sync.Mutex
	commits []eval.CommitInfo
}

func (e *ienv) start(t *testing.T, o nodeOpts) *node {
	t.Helper()
	if o.params == (lease.Params{}) {
		o.params = itestParams
	}
	var source eval.QuerySource = o.src
	switch {
	case o.source != nil:
		source = o.source
	case o.src == nil:
		o.src = &evaltest.FakeSource{Fn: valueA}
		source = o.src
	}
	db, err := store.Open(itestCtx(t), e.tdb.AppURL, 16)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	if err := db.UseLeaseURL(itestCtx(t), e.tdb.AppURL); err != nil {
		t.Fatal(err)
	}
	n := &node{t: t, db: db, src: o.src, log: &logRec{}, done: make(chan struct{})}
	logger := slog.New(n.log)
	n.self = core.Member{Instance: uuid.New(), Name: "itest", Version: "test", Roles: []string{"all"}, StartedAt: time.Now()}
	ls := lease.FromDB(db)
	if o.leaseStore != nil {
		ls = o.leaseStore(ls)
	}
	n.l = lease.New(ls, core.JobAlertingLeader, n.self.Instance, o.params, lease.Options{Logger: logger})
	var pdb *pulsusdb.Client
	if o.yield != nil {
		n.health = pdbsource.NewHealth(o.yield.window, time.Now)
		pdb = pulsusdb.New(pulsusdb.Options{Transport: o.yield.transport, AlertingTransport: o.yield.transport})
		source = pdbsource.New(pdbsource.Options{PulsusDB: pdb, Health: n.health, Logger: logger})
		n.src = nil
	}
	n.ev = eval.New(eval.Options{DB: db, Source: source, Clock: e.clock.Now, Workers: o.workers, QueryTimeout: o.queryTimeout,
		Refresh: o.refresh, Logger: logger,
		OnCommit: func(c eval.CommitInfo) {
			n.mu.Lock()
			n.commits = append(n.commits, c)
			n.mu.Unlock()
		},
		OnWedged: func(ctx context.Context) { _ = n.cand.Abdicate(ctx, leader.AbdicateQuerySourceWedged) },
	})
	if o.reader != nil {
		n.ev.SetReader(o.reader(eval.DBReader(db)))
	}
	var fenced leader.FencedDB = db
	if o.fenced != nil {
		fenced = o.fenced(db)
	}
	deps := leader.Deps{DB: db, Fenced: fenced, Lease: n.l, Org: e.org, Work: n.ev.Work, Self: n.self, Logger: logger}
	if o.yield != nil {
		p, err := pdbsource.NewProber(pdbsource.ProberOptions{PulsusDB: pdb, Bindings: n.ev.Bindings, Health: n.health,
			PGNow: n.l.Clock().Now, Every: o.yield.probe, Timeout: o.yield.probe * 4 / 5, Logger: logger})
		if err != nil {
			t.Fatal(err)
		}
		n.prober = p
		deps.Partition, deps.PulsusDBStats = n.health, p.Stats
		deps.Yield, deps.HeartbeatEvery = o.yield.params, o.yield.heartbeat
		if o.peers != nil {
			deps.Peers = o.peers(db)
		}
	}
	n.cand = leader.New(deps)
	ctx, cancel := context.WithCancel(context.Background())
	n.cancel = cancel
	if n.prober != nil {
		go n.prober.Run(ctx)
	}
	go n.ev.Run(ctx)
	go func() { defer close(n.done); n.cand.Run(ctx) }()
	t.Cleanup(n.stop)
	t.Cleanup(func() {
		if !t.Failed() {
			return
		}
		n.log.mu.Lock()
		defer n.log.mu.Unlock()
		for _, r := range n.log.recs {
			t.Logf("node %s log: %s %v", n.self.Instance.String()[:8], r.msg, r.attrs)
		}
	})
	return n
}

// stop shuts the node down gracefully (release and NOTIFY).
func (n *node) stop() {
	n.once.Do(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = n.cand.Shutdown(ctx)
		cancel()
		n.cancel()
		<-n.done
		n.release()
	})
}

// release releases the fake source's hung calls (none for another source).
func (n *node) release() {
	if n.src != nil {
		n.src.Release()
	}
}

// crash ends the node without releasing its lease.
func (n *node) crash() {
	n.once.Do(func() {
		n.cancel()
		<-n.done
		n.release()
	})
}

func (n *node) leading() bool {
	_, ok := n.l.Current()
	return ok
}

func waitFor(t *testing.T, within time.Duration, what string, cond func() bool) time.Duration {
	t.Helper()
	start := time.Now()
	for !cond() {
		if time.Since(start) > within {
			t.Fatalf("%s: not within %v", what, within)
		}
		time.Sleep(10 * time.Millisecond)
	}
	return time.Since(start)
}

func (n *node) committed(rule uuid.UUID, at time.Time) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, c := range n.commits {
		if c.Rule == rule && c.Tick.Equal(at) {
			return true
		}
	}
	return false
}

func (n *node) commitsOf(rule uuid.UUID) []time.Time {
	n.mu.Lock()
	defer n.mu.Unlock()
	var out []time.Time
	for _, c := range n.commits {
		if c.Rule == rule {
			out = append(out, c.Tick)
		}
	}
	return out
}

// waitCommit waits until the node committed rule's tick at.
func (n *node) waitCommit(rule uuid.UUID, at time.Time) {
	n.t.Helper()
	waitFor(n.t, 15*time.Second, "commit of "+at.Format(time.RFC3339), func() bool { return n.committed(rule, at) })
}

// inSnapshot reports whether the node's cache holds rule (at version v when v > 0).
func (n *node) inSnapshot(rule uuid.UUID, v int64) bool {
	r, ok := n.ev.Rule(rule)
	return ok && (v == 0 || r.Version == v)
}

// fencedHook wraps a FencedDB: before runs ahead of every FencedTx (it may fail it).
type fencedHook struct {
	inner  leader.FencedDB
	mu     sync.Mutex
	before func(n int) error
	after  func(n int) error // after a successful commit: a lost reply
	twice  bool              // run fn in two committed transactions
	n      int
}

func (h *fencedHook) FencedTx(ctx context.Context, org core.OrgID, f core.Fence, fn func(context.Context, *store.OrgTx) error) error {
	h.mu.Lock()
	h.n++
	n, before, after, twice := h.n, h.before, h.after, h.twice
	h.mu.Unlock()
	if before != nil {
		if err := before(n); err != nil {
			return err
		}
	}
	if err := h.inner.FencedTx(ctx, org, f, fn); err != nil {
		return err
	}
	if twice {
		if err := h.inner.FencedTx(ctx, org, f, fn); err != nil {
			return err
		}
	}
	if after != nil {
		return after(n)
	}
	return nil
}

func (h *fencedHook) calls() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.n
}

func (h *fencedHook) set(before func(n int) error, twice bool) {
	h.mu.Lock()
	h.before, h.twice = before, twice
	h.mu.Unlock()
}

// reloads counts a node's reads of its rules' marks: a term makes one for a rule whose commit
// failed, after it has dealt with the failure.
type reloads struct {
	eval.Reader
	n atomic.Int64
}

func (r *reloads) wrap(rd eval.Reader) eval.Reader { r.Reader = rd; return r }

func (r *reloads) ReadOrg(ctx context.Context, org core.OrgID, fn func(context.Context, eval.OrgReader) error) error {
	return r.Reader.ReadOrg(ctx, org, func(ctx context.Context, or eval.OrgReader) error { return fn(ctx, reloadsOrg{or, r}) })
}

type reloadsOrg struct {
	eval.OrgReader
	r *reloads
}

func (o reloadsOrg) RuleEvalMarks(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]time.Time, error) {
	o.r.n.Add(1)
	return o.OrgReader.RuleEvalMarks(ctx, ids)
}

// failWrite sets the clock to at and waits until the write of the tick due then has failed and the
// evaluator has dealt with it. The rule's retry waits for 1 s of the clock from the time the
// failure is dealt with, and this clock stands still between two calls: moved on between the write
// and that, it would stand before the retry for good.
func (e *ienv) failWrite(t *testing.T, hook *fencedHook, rl *reloads, at time.Time) {
	t.Helper()
	calls, read := hook.calls(), rl.n.Load()
	e.clock.Set(at)
	waitFor(t, 10*time.Second, "a failed write", func() bool { return hook.calls() > calls })
	waitFor(t, 10*time.Second, "the reload after it", func() bool { return rl.n.Load() > read })
}

// q is a one-value text query as the superuser.
func (e *ienv) q(sql string, args ...any) string { return e.super.String(sql, args...) }

func (e *ienv) n(t *testing.T, sql string, args ...any) int {
	t.Helper()
	v, err := strconv.Atoi(e.q(sql, args...))
	if err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return v
}

// instanceState reads an instance's state from its eval_state.
func (e *ienv) instanceState(t *testing.T, rule uuid.UUID, lh [8]byte) (string, bool) {
	t.Helper()
	rows, err := e.super.Rows("SELECT eval_state->>'state' FROM alert_instances WHERE rule_id = $1 AND labels_hash = $2", rule, lh[:])
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) == 0 {
		return "", false
	}
	return rows[0][0], true
}
