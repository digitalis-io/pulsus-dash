//go:build itest

package watchdog

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/oauth2cc"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/teams"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webhook"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The watchdog's itests: real Postgres (PG 15 and 16), the real secret store, a delivery worker
// the test starts and stops, webhook receivers whose answers the test sets, and watchdog passes
// driven by hand (MinRevisit of 1 ns, so every pass visits the organisation). Windows and
// lifetimes are crossed by moving the stored times back, never by waiting.

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

var registerOnce sync.Once

// wdClock is the token cache's clock (#602): the wall clock moved forward by what the tests add.
var wdClock skewClock

type skewClock struct{ off atomic.Int64 }

func (c *skewClock) Now() time.Time { return time.Now().Add(time.Duration(c.off.Load())) }

func (c *skewClock) Add(d time.Duration) { c.off.Add(int64(d)) }

// henv is one migrated database with its bootstrap organisation, the secret store, an optional
// running delivery worker and the superuser session.
type henv struct {
	tdb    *storetest.TestDB
	db     *store.Db
	org    core.OrgID
	sec    *secrets.Store
	super  *storetest.Session
	logs   *syncBuffer
	logger *slog.Logger

	mu     sync.Mutex
	worker *running
}

// running is a started delivery worker.
type running struct {
	w      *notify.Worker
	cancel context.CancelFunc
	done   chan struct{}
}

func newEnv(t *testing.T, c storetest.Cluster) *henv {
	t.Helper()
	registerOnce.Do(func() {
		tokens, err := oauth2cc.NewCache(oauth2cc.CacheOptions{Now: wdClock.Now})
		if err != nil {
			panic(err)
		}
		notify.Register(webhook.New(webhook.Options{AllowHTTP: true, Tokens: tokens}))
		notify.Register(teams.New(teams.Options{AllowHTTP: true}))
	})
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	db, err := store.Open(itestCtx(t), tdb.AppURL, 16)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	org, err := uuid.Parse(storetest.QueryString(t, tdb.SuperURL, "SELECT bootstrap_org_id::text FROM install_state"))
	if err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	ring, err := secrets.NewKeyring(key, nil)
	if err != nil {
		t.Fatal(err)
	}
	logs := &syncBuffer{}
	logger := slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	e := &henv{tdb: tdb, db: db, org: core.OrgID(org), sec: secrets.New(db, ring, logger), super: storetest.OpenSession(t, tdb.SuperURL),
		logs: logs, logger: logger}
	t.Cleanup(e.stopWorker)
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("logs:\n%s", logs.String())
		}
	})
	return e
}

// startWorker starts a delivery worker (4 runs, 100 ms poll, half-range backoff jitter).
func (e *henv) startWorker(t *testing.T) {
	t.Helper()
	e.startWorkerWith(t, nil)
}

// startWorkerWith starts a delivery worker with the worker's test hook at (nil: none).
func (e *henv) startWorkerWith(t *testing.T, at func(notify.HookPoint, *notify.HookInfo) bool) {
	t.Helper()
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.worker != nil {
		return
	}
	loop := []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
	eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true, Exceptions: map[core.OrgID][]netip.Prefix{e.org: loop}}, egress.Options{})
	o := notify.Options{DB: e.db, Secrets: e.sec, Egress: eg, Templates: templates.New(), Workers: 4, Poll: 100 * time.Millisecond,
		PublicURL: "https://dash.example.test", Version: "1.0.0-test", Logger: e.logger, Registerer: prometheus.NewRegistry(),
		Rand: func() float64 { return 0.5 }}
	if at != nil {
		notify.SetHooks(&o, at, nil)
	}
	w, err := notify.NewWorker(o)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	r := &running{w: w, cancel: cancel, done: make(chan struct{})}
	go func() {
		defer close(r.done)
		w.Run(ctx)
	}()
	e.worker = r
}

// stopWorker drains and stops the worker, if one runs.
func (e *henv) stopWorker() {
	e.mu.Lock()
	r := e.worker
	e.worker = nil
	e.mu.Unlock()
	if r == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = r.w.Shutdown(ctx)
	r.cancel()
	<-r.done
}

// watchdog is a watchdog of the env's database that visits the organisation on every pass.
func (e *henv) watchdog(t *testing.T) *Watchdog {
	t.Helper()
	w, err := New(Options{DB: e.db, Bootstrap: e.org, DeliveryEnabled: true, PublicURL: "https://dash.example.test",
		MinRevisit: time.Nanosecond, Logger: e.logger, Registerer: prometheus.NewRegistry()})
	if err != nil {
		t.Fatal(err)
	}
	return w
}

// pass runs one pass of w and fails the test on an error.
func (e *henv) pass(t *testing.T, w *Watchdog) {
	t.Helper()
	if err := w.Pass(itestCtx(t)); err != nil {
		t.Fatalf("watchdog pass: %v", err)
	}
}

// q runs a superuser query returning one string.
func (e *henv) q(t *testing.T, sql string, args ...any) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, sql, args...)
}

func (e *henv) n(t *testing.T, sql string, args ...any) int64 {
	t.Helper()
	return storetest.QueryInt(t, e.tdb.SuperURL, sql, args...)
}

func (e *henv) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, sql, args...)
}

// recv is a webhook receiver whose answer the test sets (200 by default); it records every
// request with the status it answered.
type recv struct {
	*httptest.Server
	mu     sync.Mutex
	status int
	posts  []post
}

type post struct {
	status int
	body   wireBody
	raw    []byte
}

// wireBody is the part of the webhook body the tests read.
type wireBody struct {
	Status             string            `json:"status"`
	NotificationReason string            `json:"notificationReason"`
	IdempotencyKey     string            `json:"idempotencyKey"`
	CommonAnnotations  map[string]string `json:"commonAnnotations"`
	TruncatedAlerts    int               `json:"truncatedAlerts"`
	Alerts             []struct {
		Status      string            `json:"status"`
		Labels      map[string]string `json:"labels"`
		Annotations map[string]string `json:"annotations"`
		StartsAt    string            `json:"startsAt"`
		EndsAt      string            `json:"endsAt"`
	} `json:"alerts"`
}

func newRecv(t *testing.T) *recv {
	t.Helper()
	rc := &recv{status: http.StatusOK}
	rc.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var b wireBody
		_ = json.Unmarshal(raw, &b)
		rc.mu.Lock()
		st := rc.status
		rc.posts = append(rc.posts, post{status: st, body: b, raw: raw})
		rc.mu.Unlock()
		w.WriteHeader(st)
	}))
	t.Cleanup(rc.Close)
	return rc
}

// answer sets the status of the following requests.
func (rc *recv) answer(status int) {
	rc.mu.Lock()
	rc.status = status
	rc.mu.Unlock()
}

func (rc *recv) all() []post {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return append([]post(nil), rc.posts...)
}

// ok are the requests answered 200.
func (rc *recv) ok() []post {
	var out []post
	for _, p := range rc.all() {
		if p.status == http.StatusOK {
			out = append(out, p)
		}
	}
	return out
}

// waitFor polls cond every 50 ms until it holds or d passes.
func waitFor(t *testing.T, d time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(d)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out after %v waiting for %s", d, what)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// cp seeds a contact point with one webhook integration "hook" posting to url (6 attempts, 5 s
// timeout) and returns its id and uid.
func (e *henv) cp(t *testing.T, name, url string, retries int) (uuid.UUID, string) {
	t.Helper()
	id := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Name: name, Retries: retries, TimeoutSeconds: 5,
		Hook: notifytest.Hook{URL: url}})
	return id, e.q(t, "SELECT uid FROM contact_points WHERE id = $1", id)
}

// fallback seeds a contact point posting to rc and makes it the fallback.
func (e *henv) fallback(t *testing.T, name string, rc *recv) (uuid.UUID, string) {
	t.Helper()
	id, uid := e.cp(t, name, rc.URL+"/"+name, 10)
	e.setFallback(t, id, true)
	return id, uid
}

func (e *henv) setFallback(t *testing.T, id uuid.UUID, on bool) {
	t.Helper()
	e.exec(t, "UPDATE contact_points SET is_fallback = $2, version = version + 1 WHERE id = $1", id, on)
}

// lagRule inserts a live 30 s rule last evaluated ten minutes ago (rule_not_evaluating) and
// returns its id.
func (e *henv) lagRule(t *testing.T, uid string) uuid.UUID {
	t.Helper()
	spec, _ := json.Marshal(map[string]any{"title": "Rule " + uid, "severity": "SEV2", "interval": "30s", "for": "0", "kind": "threshold"})
	id := uuid.New()
	e.exec(t, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING",
		uuid.UUID(e.org))
	e.exec(t, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard, last_eval_at)
		SELECT $1, $2, $3, f.id, gen_random_uuid(), $4, 'threshold', 1, 1, 0, now() - interval '10 minutes' FROM folders f WHERE f.org_id = $1 AND f.uid = 'root'`,
		uuid.UUID(e.org), id, uid, "Rule "+uid)
	e.exec(t, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source, created_at)
		VALUES ($1, $2, 1, $3::text::jsonb, 1, sha256(convert_to($3::text, 'UTF8')), 'local', 'ui', now() - interval '1 hour')`,
		uuid.UUID(e.org), id, string(spec))
	return id
}

// freshen marks the rule evaluated now (its rule_not_evaluating clears).
func (e *henv) freshen(t *testing.T, rule uuid.UUID) {
	t.Helper()
	e.exec(t, "UPDATE alert_rules SET last_eval_at = now() WHERE id = $1", rule)
}

// stale marks the rule last evaluated ten minutes ago.
func (e *henv) stale(t *testing.T, rule uuid.UUID) {
	t.Helper()
	e.exec(t, "UPDATE alert_rules SET last_eval_at = now() - interval '10 minutes' WHERE id = $1", rule)
}

// failing inserts n contact points ("bad-001"…) each with one enabled integration "hook" whose
// health holds three consecutive failures, and returns their uids.
func (e *henv) failing(t *testing.T, n int) []string {
	t.Helper()
	e.exec(t, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at)
		SELECT $1, gen_random_uuid(), 'bad-' || lpad(i::text, 3, '0'), 'Bad ' || i,
		  '[{"uid":"hook","kind":"webhook","disabled":false,"settings":{}}]'::jsonb, '{}'::jsonb, 1, now(), now()
		FROM generate_series(1, $2::int) i`, uuid.UUID(e.org), n)
	e.exec(t, `INSERT INTO pipeline_integration_health (org_id, contact_point_id, integration_uid, consecutive_failures)
		SELECT org_id, id, 'hook', 3 FROM contact_points WHERE org_id = $1 AND uid LIKE 'bad-%'`, uuid.UUID(e.org))
	var out []string
	for i := 1; i <= n; i++ {
		out = append(out, "bad-"+leftPad(i))
	}
	return out
}

func leftPad(i int) string {
	s := strconv.Itoa(i)
	for len(s) < 3 {
		s = "0" + s
	}
	return s
}

// recoverAll clears every failing integration's run, passes once (the clear hold starts), moves
// the hold back past ClearHold and passes again: every integration_failing resolves.
func (e *henv) recoverAll(t *testing.T, w *Watchdog) {
	t.Helper()
	e.exec(t, "UPDATE pipeline_integration_health SET consecutive_failures = 0 WHERE org_id = $1", uuid.UUID(e.org))
	e.pass(t, w)
	e.exec(t, "UPDATE pipeline_alerts SET clear_since = clear_since - interval '11 minutes' WHERE org_id = $1 AND clear_since IS NOT NULL",
		uuid.UUID(e.org))
	e.pass(t, w)
}

// age moves every lane's last delivery back by d (crossing the 5-minute window or the 4-hour
// repeat without waiting).
func (e *henv) age(t *testing.T, d time.Duration) {
	t.Helper()
	e.exec(t, "UPDATE pipeline_lanes SET last_sent_at = last_sent_at - make_interval(secs => $2) WHERE org_id = $1 AND last_sent_at IS NOT NULL",
		uuid.UUID(e.org), d.Seconds())
}

// metaJob is a meta delivery job as stored.
type metaJob struct {
	ID      uuid.UUID
	CP      string // the contact point's uid
	Status  string
	Key     string // hex of idem_key
	Attempt int64
	N       notify.Notification
}

// metaJobs are the organisation's meta jobs in enqueue order.
func (e *henv) metaJobs(t *testing.T) []metaJob {
	t.Helper()
	var out []metaJob
	for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, `SELECT j.id::text, c.uid, j.status, encode(j.idem_key, 'hex'), j.attempt::text, j.payload::text
		FROM delivery_jobs j JOIN contact_points c ON c.org_id = j.org_id AND c.id = j.contact_point_id
		WHERE j.org_id = $1 AND j.payload->>'groupKey' = '@meta' ORDER BY j.created_at, j.id`, uuid.UUID(e.org)) {
		var n notify.Notification
		if err := json.Unmarshal([]byte(r[5]), &n); err != nil {
			t.Fatalf("meta payload: %v", err)
		}
		att, _ := strconv.ParseInt(r[4], 10, 64)
		out = append(out, metaJob{ID: uuid.MustParse(r[0]), CP: r[1], Status: r[2], Key: r[3], Attempt: att, N: n})
	}
	return out
}

// pendingMeta counts the organisation's unfinished meta jobs.
func (e *henv) pendingMeta(t *testing.T) int64 {
	t.Helper()
	return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND payload->>'groupKey' = '@meta' AND done_at IS NULL", uuid.UUID(e.org))
}

// settledMeta waits until no meta job is pending.
func (e *henv) settledMeta(t *testing.T) {
	t.Helper()
	waitFor(t, 60*time.Second, "the meta jobs to finish", func() bool { return e.pendingMeta(t) == 0 })
}

// lane is the stored lane of the fallback integration "hook".
type laneRow struct {
	Seq      int64
	Lineage  string // "" NULL
	FirstKey string // hex, "" NULL
	JobID    string
	Retired  bool
	Found    bool
}

func (e *henv) lane(t *testing.T, fallbackUID string) laneRow {
	t.Helper()
	rows := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT seq::text, coalesce(lineage_id::text, ''), coalesce(encode(first_key, 'hex'), ''),
		coalesce(job_id::text, ''), retired::text FROM pipeline_lanes WHERE org_id = $1 AND fallback_uid = $2 AND integration_uid = 'hook'
		ORDER BY fallback_generation DESC LIMIT 1`,
		uuid.UUID(e.org), fallbackUID)
	if len(rows) == 0 {
		return laneRow{}
	}
	seq, _ := strconv.ParseInt(rows[0][0], 10, 64)
	return laneRow{Seq: seq, Lineage: rows[0][1], FirstKey: rows[0][2], JobID: rows[0][3], Retired: rows[0][4] == "true", Found: true}
}

// labels are the members' pulsus_meta labels of a body, sorted as sent.
func subjects(b wireBody, label string) []string {
	var out []string
	for _, a := range b.Alerts {
		out = append(out, a.Labels[label])
	}
	return out
}

// metaKeyHex is the hex job key of the lane's seq-th job (integration index 0).
func metaKeyHex(org core.OrgID, lineage string, seq int64) string {
	k := MetaKey(org, uuid.MustParse(lineage), "hook", seq)
	jk := notify.JobKey(k[:], 0)
	return hex.EncodeToString(jk[:])
}
