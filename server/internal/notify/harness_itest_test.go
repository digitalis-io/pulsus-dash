//go:build itest

package notify_test

import (
	"bytes"
	"context"
	"encoding/hex"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"crypto/rand"
	"encoding/base64"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/incidentio"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/jira"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/oauth2cc"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/pagerduty"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/push"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/slack"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/teams"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webhook"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The delivery engine's itests: real Postgres (PG 15 and 16), the real secret store with a KEK
// file, an egress client with a loopback exception for the test organisation, httptest receivers
// and captured logs.

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// syncBuffer is a log sink shared by goroutines.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return bytes.Clone(b.buf.Bytes())
}

// fakeResolver maps test host names to loopback; any other name does not resolve.
type fakeResolver map[string][]netip.Addr

func (f fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	if a, ok := f[host]; ok {
		return a, nil
	}
	return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
}

var registerOnce sync.Once

// env is one migrated database with the app pool, the bootstrap organisation, the secret store
// and the egress client.
type env struct {
	tdb    *storetest.TestDB
	db     *store.Db
	org    core.OrgID
	sec    *secrets.Store
	eg     *egress.Client
	logs   *syncBuffer
	logger *slog.Logger
}

func newEnv(t *testing.T, c storetest.Cluster) *env {
	t.Helper()
	registerOnce.Do(registerAll)
	return newEnvAt(t, c, nil)
}

// registerAll registers the integrations as serve does, with http URLs and plain SMTP allowed.
func registerAll() {
	notify.Register(observedWebhook{webhook.New(webhook.Options{AllowHTTP: true})})
	notify.Register(slack.New(slack.Options{AllowHTTP: true}))
	// Teams takes http URLs here only, for the plain httptest stub (serve never sets it).
	notify.Register(teams.New(teams.Options{AllowHTTP: true}))
	em, err := email.New(email.Options{AllowPlainSMTP: true})
	if err != nil {
		panic(err)
	}
	notify.Register(em)
	notify.Register(push.New(push.Options{AllowHTTP: true, PublicURL: "https://dash.example.test"}))
	// PagerDuty's endpoints are the process-wide Events v2 stub (#754).
	ev := notifytest.PagerDutyEvents().EnqueueURL()
	notify.Register(pagerduty.New(pagerduty.Options{AllowHTTP: true, URLs: map[string]string{"us": ev, "eu": ev}}))
	// incident.io's host is the process-wide stand-in (#756).
	notify.Register(incidentio.New(incidentio.Options{AllowHTTP: true, Base: notifytest.IncidentSources().URL}))
	// Jira takes http URLs here for the plain stand-in (#757).
	notify.Register(jira.New(jira.Options{AllowHTTP: true}))
}

// newEnvAt is newEnv with the migrations of fsys (nil: this binary's).
func newEnvAt(t *testing.T, c storetest.Cluster, fsys fs.FS) *env {
	t.Helper()
	registerOnce.Do(registerAll)
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	opts := store.MigrateOptions{Seed: seed, FS: fsys}
	if fsys != nil {
		// A schema before migration 25 (no pulsus_bind_org): bind the default classes.
		opts = opts.BindDefaultsForTest()
	}
	if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, opts); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	db, err := store.Open(itestCtx(t), tdb.AppURL, 12)
	if err != nil {
		t.Fatal(err)
	}
	if fsys != nil {
		db.BindDefaultsForTest()
	}
	t.Cleanup(db.Close)
	org, err := uuid.Parse(storetest.QueryString(t, tdb.SuperURL, "SELECT bootstrap_org_id::text FROM install_state"))
	if err != nil {
		t.Fatal(err)
	}
	// The KEK comes from a file, as serve reads it.
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	kek := filepath.Join(t.TempDir(), "kek")
	if err := os.WriteFile(kek, []byte(base64.StdEncoding.EncodeToString(key)), 0o400); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(t.TempDir(), "pulsus-dash.yaml")
	if err := os.WriteFile(cfgPath, []byte("kek:\n  provider: file\n  key_ref: file:"+kek+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(config.Sources{ConfigPath: cfgPath})
	if err != nil {
		t.Fatal(err)
	}
	cur, extra, err := cfg.KEKKeys()
	if err != nil {
		t.Fatal(err)
	}
	ring, err := secrets.NewKeyring(cur, extra)
	if err != nil {
		t.Fatal(err)
	}
	logs := &syncBuffer{}
	logger := slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	e := &env{tdb: tdb, db: db, org: core.OrgID(org), sec: secrets.New(db, ring, logger), logs: logs, logger: logger}
	e.eg = egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
		Exceptions: map[core.OrgID][]netip.Prefix{e.org: {netip.MustParsePrefix("127.0.0.0/8")}}},
		egress.Options{Resolver: fakeResolver{"hook.example.test": {netip.MustParseAddr("127.0.0.1")},
			notifytest.SMTPName: {netip.MustParseAddr("127.0.0.1")}}})
	return e
}

// migrate applies this binary's migrations to the env's database.
func (e *env) migrate(t *testing.T) (store.MigrateResult, error) {
	t.Helper()
	return store.Migrate(itestCtx(t), e.tdb.OwnerURL, store.MigrateOptions{})
}

// newOrg inserts an organisation (without an egress exception).
func (e *env) newOrg(t *testing.T) core.OrgID {
	t.Helper()
	org, _ := core.NewOrgID()
	storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $2)", uuid.UUID(org), "o-"+org.String()[24:])
	return org
}

// wopts are a test worker's options.
type wopts struct {
	workers      int
	at           func(notify.HookPoint, *notify.HookInfo) bool
	finalised    func(*notify.HookInfo, int64)
	redaction    redact.Loader
	publicURL    string        // "" = https://dash.example.test
	noPublicURL  bool          // server.public_url isn't set
	db           *store.Db     // nil = the env's pool
	pauseRecheck time.Duration // 0 = the worker's default
	ticketSettle time.Duration // 0 = the worker's default (#757)
	poll         time.Duration // 0 = 200 ms
	hostLimits   map[string]notify.RateLimit
	now          func() time.Time  // nil = time.Now
	templates    *templates.Engine // nil = a new engine
}

// running is a started worker; kill stops its claiming at once (a crash), stop shuts it down.
type running struct {
	w      *notify.Worker
	reg    *prometheus.Registry
	cancel context.CancelFunc
	done   chan struct{}
	once   sync.Once
}

func (r *running) kill() { r.cancel() }

func (r *running) stop() {
	r.once.Do(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = r.w.Shutdown(ctx)
		r.cancel()
		<-r.done
	})
}

func (e *env) start(t *testing.T, o wopts) *running {
	t.Helper()
	if o.workers == 0 {
		o.workers = 4
	}
	reg := prometheus.NewRegistry()
	if o.publicURL == "" && !o.noPublicURL {
		o.publicURL = "https://dash.example.test"
	}
	db := e.db
	if o.db != nil {
		db = o.db
	}
	if o.poll == 0 {
		o.poll = 200 * time.Millisecond
	}
	if o.templates == nil {
		o.templates = templates.New()
	}
	opts := notify.Options{DB: db, Secrets: e.sec, Egress: e.eg, Redaction: o.redaction, Templates: o.templates, Workers: o.workers, Poll: o.poll,
		PublicURL: o.publicURL, Version: "1.0.0-test", Logger: e.logger, Registerer: reg, Rand: func() float64 { return 0 }, HostLimits: o.hostLimits, Now: o.now}
	notify.SetHooks(&opts, o.at, o.finalised)
	if o.pauseRecheck > 0 {
		notify.SetPauseRecheck(&opts, o.pauseRecheck)
	}
	if o.ticketSettle > 0 {
		notify.SetTicketSettle(&opts, o.ticketSettle)
	}
	w, err := notify.NewWorker(opts)
	if err != nil {
		t.Fatalf("NewWorker: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	r := &running{w: w, reg: reg, cancel: cancel, done: make(chan struct{})}
	go func() {
		defer close(r.done)
		w.Run(ctx)
	}()
	t.Cleanup(r.stop)
	return r
}

// killAt returns a hook that ends the first n runs reaching p (and kills the worker's claiming
// when kill is set).
func killAt(p notify.HookPoint, n int, onKill func()) func(notify.HookPoint, *notify.HookInfo) bool {
	var mu sync.Mutex
	left := n
	return func(at notify.HookPoint, _ *notify.HookInfo) bool {
		if at != p {
			return true
		}
		mu.Lock()
		defer mu.Unlock()
		if left <= 0 {
			return true
		}
		left--
		if onKill != nil {
			onKill()
		}
		return false
	}
}

// req is one request a receiver got.
type req struct {
	at     time.Time
	header http.Header
	body   []byte
	path   string
}

// receiver is an httptest server whose answer to the i-th request (from 0) is answer(i, w, r).
type receiver struct {
	*httptest.Server
	mu   sync.Mutex
	reqs []req
}

func newReceiver(t *testing.T, answer func(i int, w http.ResponseWriter, r *http.Request)) *receiver {
	t.Helper()
	rc := &receiver{}
	rc.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		rc.mu.Lock()
		i := len(rc.reqs)
		rc.reqs = append(rc.reqs, req{at: time.Now(), header: r.Header.Clone(), body: b, path: r.URL.RequestURI()})
		rc.mu.Unlock()
		answer(i, w, r)
	}))
	t.Cleanup(rc.Close)
	return rc
}

// status answers every request with code.
func status(code int) func(int, http.ResponseWriter, *http.Request) {
	return func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(code) }
}

// codes answers request i with cs[i] (the last one repeats).
func codes(cs ...int) func(int, http.ResponseWriter, *http.Request) {
	return func(i int, w http.ResponseWriter, _ *http.Request) {
		if i >= len(cs) {
			i = len(cs) - 1
		}
		w.WriteHeader(cs[i])
	}
}

func (rc *receiver) count() int {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return len(rc.reqs)
}

func (rc *receiver) all() []req {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return append([]req(nil), rc.reqs...)
}

// keyCount is the number of requests with the Idempotency-Key key (quoted) the receiver got.
func (rc *receiver) keyCount(key string) int {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	n := 0
	for _, r := range rc.reqs {
		if r.header.Get("Idempotency-Key") == key {
			n++
		}
	}
	return n
}

// keys returns the distinct Idempotency-Key values the receiver got.
func (rc *receiver) keys() map[string]int {
	out := map[string]int{}
	for _, r := range rc.all() {
		out[r.header.Get("Idempotency-Key")]++
	}
	return out
}

func quotedKey(k [32]byte) string { return `"` + hex.EncodeToString(k[:]) + `"` }

// row is one notification_deliveries row of a job, as text.
type row struct {
	attempt                                                   int64
	status, class, err, ctype, code, length, hash, at, reason string
	fencing                                                   int64
}

func (e *env) rows(t *testing.T, job uuid.UUID) []row {
	t.Helper()
	rs := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT attempt::text, status, coalesce(error_class, 'NULL'), coalesce(error, 'NULL'),
		coalesce(response_content_type, 'NULL'), coalesce(response_code::text, 'NULL'), coalesce(response_length::text, 'NULL'),
		coalesce(encode(payload_hash, 'hex'), 'NULL'), extract(epoch from at)::text, coalesce(reason, 'NULL'), fencing::text
		FROM notification_deliveries WHERE job_id = $1 ORDER BY attempt, at`, job)
	out := make([]row, 0, len(rs))
	for _, r := range rs {
		a, _ := strconv.ParseInt(r[0], 10, 64)
		f, _ := strconv.ParseInt(r[10], 10, 64)
		out = append(out, row{attempt: a, status: r[1], class: r[2], err: r[3], ctype: r[4], code: r[5], length: r[6], hash: r[7], at: r[8], reason: r[9], fencing: f})
	}
	return out
}

// jobState is a delivery_jobs row.
type jobState struct {
	status, lastErr string
	attempt, lost   int64
	token           int64
	body            []byte
	due, expires    float64
	claimed         bool
}

func (e *env) job(t *testing.T, id uuid.UUID) jobState {
	t.Helper()
	r := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT status, coalesce(last_error, 'NULL'), attempt::text, lost_resends::text, claim_token::text,
		coalesce(encode(body, 'hex'), ''), extract(epoch from due_at)::text, extract(epoch from expires_at)::text, (claim_expires_at IS NOT NULL)::text
		FROM delivery_jobs WHERE id = $1`, id)
	if len(r) != 1 {
		t.Fatalf("job %v: %d rows", id, len(r))
	}
	s := jobState{status: r[0][0], lastErr: r[0][1], claimed: r[0][8] == "true"}
	s.attempt, _ = strconv.ParseInt(r[0][2], 10, 64)
	s.lost, _ = strconv.ParseInt(r[0][3], 10, 64)
	s.token, _ = strconv.ParseInt(r[0][4], 10, 64)
	s.body, _ = hex.DecodeString(r[0][5])
	s.due, _ = strconv.ParseFloat(r[0][6], 64)
	s.expires, _ = strconv.ParseFloat(r[0][7], 64)
	return s
}

// dump is every delivery row and job as text, and the logs: the haystacks of the secret checks.
func (e *env) dump(t *testing.T) [][]byte {
	t.Helper()
	var b bytes.Buffer
	for _, q := range []string{"SELECT d::text FROM notification_deliveries d", "SELECT j::text FROM delivery_jobs j"} {
		for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, q) {
			b.WriteString(strings.Join(r, "|"))
			b.WriteByte('\n')
		}
	}
	return [][]byte{b.Bytes(), e.logs.Bytes()}
}

// waitFor polls cond every 50 ms until it holds or d passes.
func waitFor(t *testing.T, d time.Duration, what string, cond func() bool) {
	t.Helper()
	end := time.Now().Add(d)
	for !cond() {
		if time.Now().After(end) {
			t.Fatalf("timed out after %v waiting for %s", d, what)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// done reports whether the job has finished.
func (e *env) done(t *testing.T, id uuid.UUID) func() bool {
	return func() bool { return e.job(t, id).status != "pending" }
}

// metric sums the samples of a counter or gauge whose labels include want.
func metric(t *testing.T, reg *prometheus.Registry, name string, want map[string]string) float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	var sum float64
	for _, mf := range mfs {
		if mf.GetName() != name {
			continue
		}
	next:
		for _, m := range mf.GetMetric() {
			labels := map[string]string{}
			for _, l := range m.GetLabel() {
				labels[l.GetName()] = l.GetValue()
			}
			for k, v := range want {
				if labels[k] != v {
					continue next
				}
			}
			switch {
			case m.GetCounter() != nil:
				sum += m.GetCounter().GetValue()
			case m.GetGauge() != nil:
				sum += m.GetGauge().GetValue()
			}
		}
	}
	return sum
}

// holdProxy forwards TCP to Postgres; hold delays every reply byte (server to client) until a
// moment.
type holdProxy struct {
	url   string
	mu    sync.Mutex
	until time.Time
	conns sync.Map // client side → server side
}

func newHoldProxy(t *testing.T, target string) *holdProxy {
	t.Helper()
	rest := target[strings.LastIndex(target, "@")+1:]
	upstream := rest[:strings.IndexAny(rest, "/?")]
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &holdProxy{url: strings.Replace(target, upstream, ln.Addr().String(), 1)}
	conns := &p.conns
	go func() {
		for {
			down, err := ln.Accept()
			if err != nil {
				return
			}
			up, err := net.Dial("tcp", upstream)
			if err != nil {
				_ = down.Close()
				continue
			}
			conns.Store(down, up)
			go p.pipe(up, down, false)
			go p.pipe(down, up, true)
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		conns.Range(func(k, v any) bool {
			_ = k.(net.Conn).Close()
			_ = v.(net.Conn).Close()
			return true
		})
	})
	return p
}

// drop closes every connection open now (new ones are still accepted).
func (p *holdProxy) drop() {
	p.conns.Range(func(k, v any) bool {
		_ = k.(net.Conn).Close()
		_ = v.(net.Conn).Close()
		p.conns.Delete(k)
		return true
	})
}

func (p *holdProxy) hold(until time.Time) {
	p.mu.Lock()
	p.until = until
	p.mu.Unlock()
}

func (p *holdProxy) pipe(dst, src net.Conn, reply bool) {
	defer func() { _ = dst.Close(); _ = src.Close() }()
	buf := make([]byte, 32<<10)
	for {
		n, err := src.Read(buf)
		if n > 0 {
			if reply {
				p.mu.Lock()
				until := p.until
				p.mu.Unlock()
				time.Sleep(time.Until(until))
			}
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

// expiryAnchor restarts a queued job's delivery lifetime at the worker's first claim pass (#643):
// the time from the enqueue to the first claim (the worker's start, its organisation lookup) is
// the part of a run a loaded host stretches most, and it is not what an expiry test measures. A
// test that delays one step of the run across expires_at needs every step before it to happen
// before expires_at; with the lifetime counted from the claim, before() checks that it did.
type expiryAnchor struct {
	t        *testing.T
	dsn      string
	job      uuid.UUID
	lifetime time.Duration
	once     sync.Once
	set      chan struct{}
	exp      time.Time
	reached  atomic.Bool
}

// anchorAtClaim returns the anchor of job; its at must be called first by the worker's hook.
func (e *env) anchorAtClaim(t *testing.T, job uuid.UUID, lifetime time.Duration) *expiryAnchor {
	return &expiryAnchor{t: t, dsn: e.tdb.SuperURL, job: job, lifetime: lifetime, set: make(chan struct{})}
}

// at sets expires_at to the database clock plus the lifetime on the first claim pass, before its
// claim statement (every other pass waits for it in the Once).
func (a *expiryAnchor) at(p notify.HookPoint) {
	if p != notify.HookClaimStart {
		return
	}
	a.once.Do(func() {
		v := storetest.QueryString(a.t, a.dsn, `UPDATE delivery_jobs SET expires_at = clock_timestamp() + make_interval(secs => $2)
			WHERE id = $1 RETURNING extract(epoch from expires_at)::text`, a.job, a.lifetime.Seconds())
		f, err := strconv.ParseFloat(v, 64)
		if err != nil {
			a.t.Errorf("anchored expires_at %q: %v", v, err)
		}
		a.exp = time.Unix(0, int64(f*1e9))
		close(a.set)
	})
}

// expiry is the anchored expires_at; it waits for the first claim pass.
func (a *expiryAnchor) expiry() time.Time {
	select {
	case <-a.set:
		return a.exp
	case <-time.After(claimWait):
		a.t.Error("no claim pass anchored the job's expires_at")
		return time.Time{}
	}
}

// before records that the run reached the step the test delays, and a failed precondition when
// it reached it at or after expires_at: the delay put at that step was not what expired the job.
func (a *expiryAnchor) before(step string) {
	a.reached.Store(true)
	if late := time.Since(a.expiry()); late >= 0 {
		a.t.Errorf("precondition: %s reached %v after expires_at (lifetime %v from the claim)", step, late, a.lifetime)
	}
}

// wasReached records a failed precondition when the run never reached the delayed step: it ended
// at an earlier step, so the outcome checked after it is not the delay's.
func (a *expiryAnchor) wasReached(step string) {
	a.t.Helper()
	if !a.reached.Load() {
		a.t.Errorf("precondition: the run ended before %s (lifetime %v from the claim)", step, a.lifetime)
	}
}

// observedWebhook is the webhook notifier with its sends observable per job (#643, #711): every
// other method is the webhook's own; a job with an observer has its before called as each send
// starts and its after once the send has returned, with the context the send ran under and when
// that context's Done fired (zero: it had not fired by the return).
type observedWebhook struct{ *webhook.Notifier }

// sendObserver observes one job's sends; before's result is passed to the same send's after.
type sendObserver struct {
	before func(dc *notify.DeliveryCtx) any
	after  func(ctx context.Context, dc *notify.DeliveryCtx, state any, err error, doneAt time.Time)
}

// sendObservers maps a job id to its *sendObserver.
var sendObservers sync.Map

// Send runs the webhook's send between the job's observer calls.
func (n observedWebhook) Send(ctx context.Context, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	v, ok := sendObservers.Load(dc.Job)
	if !ok {
		return n.forOrg(dc.Org).Send(ctx, rn, dc)
	}
	o := v.(*sendObserver)
	return n.observed(ctx, rn, dc, o)
}

// observed is Send between o's calls.
func (n observedWebhook) observed(ctx context.Context, rn *notify.RenderedNotification, dc *notify.DeliveryCtx, o *sendObserver) (notify.Receipt, error) {
	var state any
	if o.before != nil {
		state = o.before(dc)
	}
	// When ctx's Done fires, in process: AfterFunc runs once it has, and a stop that fails means
	// it has started, so its time is read after it ends.
	fired := make(chan time.Time, 1)
	stop := context.AfterFunc(ctx, func() { fired <- time.Now() })
	rc, err := n.forOrg(dc.Org).Send(ctx, rn, dc)
	var doneAt time.Time
	if !stop() {
		doneAt = <-fired
	}
	if o.after != nil {
		o.after(ctx, dc, state, err, doneAt)
	}
	return rc, err
}

// tokenCaches maps an organisation to its OAuth2 token cache (#602): its webhook sends and token
// requests use it instead of the registered notifier's.
var tokenCaches sync.Map

// forOrg is the webhook notifier with org's token cache, when it has one.
func (n observedWebhook) forOrg(org core.OrgID) *webhook.Notifier {
	if c, ok := tokenCaches.Load(org); ok {
		return n.WithTokens(c.(*oauth2cc.Cache))
	}
	return n.Notifier
}

// AcquireToken is the webhook's, with the organisation's token cache.
func (n observedWebhook) AcquireToken(ctx context.Context, dc *notify.DeliveryCtx) (any, error) {
	return n.forOrg(dc.Org).AcquireToken(ctx, dc)
}

// renderPads maps a job id to the size its webhook body is padded to (#709: a body over the
// worker's 4 MiB limit, which the webhook's own fitting never produces).
var renderPads sync.Map

// Render is the webhook's render, padded with spaces to the job's renderPads size.
func (n observedWebhook) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, pol redact.Policy) (notify.RenderResult, error) {
	res, err := n.Notifier.Render(rn, dc, pol)
	if v, ok := renderPads.Load(dc.Job); ok && err == nil && v.(int) > len(res.Body) {
		res.Body = append(res.Body, bytes.Repeat([]byte(" "), v.(int)-len(res.Body))...)
	}
	return res, err
}

// observeSends observes every webhook send of job until the test ends.
func observeSends(t *testing.T, job uuid.UUID, o *sendObserver) {
	sendObservers.Store(job, o)
	t.Cleanup(func() { sendObservers.Delete(job) })
}
