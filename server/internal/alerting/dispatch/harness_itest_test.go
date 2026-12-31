//go:build itest

package dispatch

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/incidentio"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/jira"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/pagerduty"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/push"
	slackkind "github.com/digitalis-io/pulsus-dash/server/internal/notify/slack"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/teams"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webhook"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The dispatcher's itests: real Postgres (PG 15 and 16), the real secret store with a KEK file,
// one delivery worker that is never killed, a non-deduplicating webhook receiver, and a settable
// clock for the dispatcher. Most tests write the outbox directly (as the evaluator would, with an
// explicit visibility stamp) and drive the dispatcher's passes by hand through a fenced writer
// whose lease they take with superuser SQL.

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// clock is a settable clock; Real makes it follow the wall clock plus an offset.
type clock struct {
	mu     sync.Mutex
	t      time.Time
	real   bool
	offset time.Duration
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.real {
		return time.Now().Add(c.offset)
	}
	return c.t
}

func (c *clock) Set(t time.Time) {
	c.mu.Lock()
	c.t, c.real = t, false
	c.mu.Unlock()
}

func (c *clock) Add(d time.Duration) {
	c.mu.Lock()
	if c.real {
		c.offset += d
	} else {
		c.t = c.t.Add(d)
	}
	c.mu.Unlock()
}

// At makes the clock follow the wall clock from t on.
func (c *clock) At(t time.Time) {
	c.mu.Lock()
	c.real, c.offset = true, time.Until(t)
	c.mu.Unlock()
}

// Real makes the clock the wall clock (plus later Adds).
func (c *clock) Real() {
	c.mu.Lock()
	c.real, c.offset = true, 0
	c.mu.Unlock()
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

// henv is one migrated database with the bootstrap organisation O, a second organisation P, the
// secret store, a running delivery worker and a receiver.
type henv struct {
	tdb    *storetest.TestDB
	db     *store.Db
	org    core.OrgID
	orgP   core.OrgID
	sec    *secrets.Store
	super  *storetest.Session
	clock  *clock
	rc     *notifytest.Receiver
	logs   *syncBuffer
	logger *slog.Logger
	worker *notify.Worker
	// pol is the notification policy service (#575); savers set its hook through saveHook.
	pol      *policy.Service
	saveHook func(ctx context.Context) error
	hookMu   sync.Mutex
	eg       *egress.Client
}

// startWorker starts a delivery worker on the env (mod changes its options) and returns it with
// a stop function (also run at the test's end).
func (e *henv) startWorker(t *testing.T, mod func(*notify.Options)) (*notify.Worker, func()) {
	t.Helper()
	o := notify.Options{DB: e.db, Secrets: e.sec, Egress: e.eg, Templates: templates.New(), Workers: 4, Poll: 100 * time.Millisecond,
		PublicURL: "https://dash.example.test", Version: "1.0.0-test", Logger: e.logger, Registerer: prometheus.NewRegistry(),
		Rand: func() float64 { return 0 }}
	if mod != nil {
		mod(&o)
	}
	w, err := notify.NewWorker(o)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		w.Run(ctx)
	}()
	var once sync.Once
	stop := func() {
		once.Do(func() {
			sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = w.Shutdown(sctx)
			scancel()
			cancel()
			<-done
		})
	}
	t.Cleanup(stop)
	return w, stop
}

// envOptions are newEnv's options: no worker at start (noWorker), or the worker's options
// changed by worker.
type envOptions struct {
	noWorker bool
	worker   func(*notify.Options)
}

func newEnv(t *testing.T, c storetest.Cluster, opts ...func(*envOptions)) *henv {
	t.Helper()
	registerOnce.Do(func() {
		notify.Register(webhook.New(webhook.Options{AllowHTTP: true}))
		em, err := email.New(email.Options{AllowPlainSMTP: true})
		if err != nil {
			panic(err)
		}
		notify.Register(em)
		notify.Register(slackkind.New(slackkind.Options{AllowHTTP: true}))
		notify.Register(teams.New(teams.Options{AllowHTTP: true}))
		// PagerDuty's endpoints are the process-wide Events v2 stub (#754).
		ev := notifytest.PagerDutyEvents().EnqueueURL()
		notify.Register(pagerduty.New(pagerduty.Options{AllowHTTP: true, URLs: map[string]string{"us": ev, "eu": ev}}))
		// incident.io's host is the process-wide stand-in (#756).
		notify.Register(incidentio.New(incidentio.Options{AllowHTTP: true, Base: notifytest.IncidentSources().URL}))
		// Jira takes http URLs here for the plain stand-in (#757).
		notify.Register(jira.New(jira.Options{AllowHTTP: true}))
		notify.Register(push.New(push.Options{AllowHTTP: true, PublicURL: "https://dash.example.test"}))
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
	if err := db.UseLeaseURL(itestCtx(t), tdb.AppURL); err != nil {
		t.Fatal(err)
	}
	org, err := uuid.Parse(storetest.QueryString(t, tdb.SuperURL, "SELECT bootstrap_org_id::text FROM install_state"))
	if err != nil {
		t.Fatal(err)
	}
	orgP, _ := core.NewOrgID()
	storetest.Exec(t, tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-p', 'Org P')", uuid.UUID(orgP))
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	kek := filepath.Join(t.TempDir(), "kek")
	if err := os.WriteFile(kek, []byte(base64.StdEncoding.EncodeToString(key)), 0o400); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(kek) //nolint:gosec // the test's own file
	if err != nil {
		t.Fatal(err)
	}
	raw, err := base64.StdEncoding.DecodeString(string(b))
	if err != nil {
		t.Fatal(err)
	}
	ring, err := secrets.NewKeyring(raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	logs := &syncBuffer{}
	logger := slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	e := &henv{tdb: tdb, db: db, org: core.OrgID(org), orgP: orgP, sec: secrets.New(db, ring, logger), super: storetest.OpenSession(t, tdb.SuperURL),
		clock: &clock{t: time.Now().UTC().Truncate(time.Millisecond)}, rc: notifytest.NewReceiver(t), logs: logs, logger: logger}
	loop := []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
	e.eg = egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true, Exceptions: map[core.OrgID][]netip.Prefix{e.org: loop, e.orgP: loop}},
		egress.Options{})
	e.pol = policy.NewService(policy.Options{DB: db, Clock: e.clock.Now, Logger: logger, BeforeCommit: func(ctx context.Context) error {
		e.hookMu.Lock()
		h := e.saveHook
		e.hookMu.Unlock()
		if h == nil {
			return nil
		}
		return h(ctx)
	}})
	var eo envOptions
	for _, o := range opts {
		o(&eo)
	}
	if !eo.noWorker {
		e.worker, _ = e.startWorker(t, eo.worker)
	}
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("logs:\n%s", logs.String())
		}
	})
	return e
}

// cp seeds a contact point of org with one webhook integration posting to the receiver; its uid
// and name are name.
func (e *henv) cp(t *testing.T, org core.OrgID, name string, def bool, opts ...func(*notifytest.ContactPoint)) uuid.UUID {
	t.Helper()
	c := notifytest.ContactPoint{Name: name, UID: name, Retries: 2, Default: def, Hook: notifytest.Hook{URL: e.rc.URL + "/" + name}}
	for _, o := range opts {
		o(&c)
	}
	return notifytest.SeedContactPoint(t, e.db, e.sec, org, c)
}

// rule inserts a rule of org (superuser SQL) with a head version whose spec is the given fields
// over {"title", "severity": "SEV2"}; it returns the rule id.
func (e *henv) rule(t *testing.T, org core.OrgID, uid string, fields map[string]any) uuid.UUID {
	t.Helper()
	spec := map[string]any{"title": "Rule " + uid, "severity": "SEV2", "annotations": map[string]string{"summary": "s-" + uid}}
	for k, v := range fields {
		spec[k] = v
	}
	sb, _ := json.Marshal(spec)
	id := uuid.New()
	storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING", uuid.UUID(org))
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
		SELECT $1, $2, $3, f.id, gen_random_uuid(), $4, 'threshold', 1, 1, 0 FROM folders f WHERE f.org_id = $1 AND f.uid = 'root'`,
		uuid.UUID(org), id, uid, spec["title"])
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
		VALUES ($1, $2, 1, $3::text::jsonb, 1, sha256(convert_to($3::text, 'UTF8')), 'local', 'ui')`, uuid.UUID(org), id, string(sb))
	return id
}

// oldRuleVersion saves fields as the rule's next head through the schema-12 statements
// (InsertRuleVersion then MoveRuleHead) as pulsus_app, as an old replica would.
func (e *henv) oldRuleVersion(t *testing.T, org core.OrgID, rule uuid.UUID, fields map[string]any) {
	t.Helper()
	spec := map[string]any{"severity": "SEV2"}
	for k, v := range fields {
		spec[k] = v
	}
	title := e.q("SELECT title FROM alert_rules WHERE id = $1", rule)
	spec["title"] = title
	sb, _ := json.Marshal(spec)
	next, _ := strconv.ParseInt(e.q("SELECT head_version + 1 FROM alert_rules WHERE id = $1", rule), 10, 64)
	err := e.db.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.ExecForTest(ctx, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, author_id, source)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ui')`, uuid.UUID(org), rule, next, sb, int64(1), make([]byte, 32), "local", nil); err != nil {
			return err
		}
		return tx.ExecForTest(ctx, `UPDATE alert_rules SET head_version = $3, etag = etag + 1, title = $4, kind = $5 WHERE org_id = $1 AND id = $2`,
			uuid.UUID(org), rule, next, title, "threshold")
	})
	if err != nil {
		t.Fatalf("old-binary rule save: %v", err)
	}
}

// oldCP runs a schema-12 contact-point statement as pulsus_app.
func (e *henv) oldCP(t *testing.T, org core.OrgID, sql string, args ...any) {
	t.Helper()
	if err := e.db.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error { return tx.ExecForTest(ctx, sql, args...) }); err != nil {
		t.Fatalf("old-binary contact point statement: %v", err)
	}
}

// The schema-12 contact-point statements (queries/contactpoints.sql), with sqlc's parameters.
const (
	oldUpdateContactPoint = `UPDATE contact_points SET name = $1, integrations = $2::jsonb,
  delivery = $3::jsonb, is_default = $4, version = version + 1, updated_at = now()
WHERE org_id = $5 AND id = $6 AND deleted_at IS NULL`
	oldSoftDeleteContactPoint = `UPDATE contact_points SET deleted_at = now(), is_default = false, version = version + 1, updated_at = now()
WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL`
)

// setDefault sets or clears is_default with the schema-12 UpdateContactPoint statement.
func (e *henv) setDefault(t *testing.T, org core.OrgID, cp uuid.UUID, def bool) {
	t.Helper()
	row := e.super.String("SELECT json_build_array(name, integrations::text, delivery::text)::text FROM contact_points WHERE id = $1", cp)
	var f []string
	if err := json.Unmarshal([]byte(row), &f); err != nil {
		t.Fatal(err)
	}
	e.oldCP(t, org, oldUpdateContactPoint, f[0], f[1], f[2], def, uuid.UUID(org), cp)
}

// setDisabled sets the only integration's disabled flag with the schema-12 statement.
func (e *henv) setDisabled(t *testing.T, org core.OrgID, cp uuid.UUID, disabled bool) {
	t.Helper()
	row := e.super.String(`SELECT json_build_array(name, jsonb_set(integrations, '{0,disabled}', to_jsonb($2::boolean))::text, delivery::text,
		is_default)::text FROM contact_points WHERE id = $1`, cp, disabled)
	var f []any
	if err := json.Unmarshal([]byte(row), &f); err != nil {
		t.Fatal(err)
	}
	e.oldCP(t, org, oldUpdateContactPoint, f[0], f[1], f[2], f[3], uuid.UUID(org), cp)
}

// emit writes one outbox event as the evaluator would: rule's series lh moving to to at "at",
// visible at visible (zero: at). It returns the event id.
func (e *henv) emit(t *testing.T, org core.OrgID, rule uuid.UUID, lh byte, to string, at, visible time.Time, flags ...string) int64 {
	t.Helper()
	if visible.IsZero() {
		visible = at
	}
	if flags == nil {
		flags = []string{}
	}
	body, _ := json.Marshal(map[string]any{"v": 1, "rule": "r", "ruleId": rule.String(), "version": 1, "placeholder": false,
		"labels": map[string]string{"series": "s" + strconv.Itoa(int(lh))}, "from": "pending", "to": to, "flags": flags, "data": "ok",
		"t": at.UTC().Format("2006-01-02T15:04:05.000Z"), "value": 1, "severity": "SEV2", "notify": true})
	idem := make([]byte, 32)
	_, _ = rand.Read(idem)
	id := e.super.String(`INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
		VALUES ($1, $2, $3, 'transition', $4, 1, $5::jsonb, $6) RETURNING id::text`, uuid.UUID(org), rule, lhBytes(lh), idem, string(body), visible)
	n, err := strconv.ParseInt(id, 10, 64)
	if err != nil {
		t.Fatalf("emit: %q", id)
	}
	return n
}

func lhBytes(lh byte) []byte { return []byte{0, 0, 0, 0, 0, 0, 0, lh} }

// q is one text value as the superuser.
func (e *henv) q(sql string, args ...any) string { return e.super.String(sql, args...) }

func (e *henv) n(t *testing.T, sql string, args ...any) int {
	t.Helper()
	v, err := strconv.Atoi(e.q(sql, args...))
	if err != nil {
		t.Fatalf("%s: %q", sql, e.q(sql, args...))
	}
	return v
}

// lease takes the alerting lease for a new holder (superuser SQL: a takeover) and returns its fence.
func (e *henv) lease(t *testing.T) core.Fence {
	t.Helper()
	holder := uuid.New()
	tok := e.q(`UPDATE job_leases SET holder = $1, fencing = fencing + 1, acquired_at = now(), renewed_at = now(),
		expires_at = now() + interval '1 hour' WHERE job_key = $2 RETURNING fencing::text`, holder, core.JobAlertingLeader)
	n, err := strconv.ParseInt(tok, 10, 64)
	if err != nil {
		t.Fatalf("lease: %q", tok)
	}
	return core.Fence{JobKey: core.JobAlertingLeader, Holder: holder, Token: n}
}

// twriter is a fenced writer for one fence. before runs ahead of each transaction, inside at the
// start of it (after the guard); twice commits each transaction's work in two transactions.
type twriter struct {
	e      *henv
	fence  core.Fence
	mu     sync.Mutex
	before func() error
	inside func()
	twice  bool
}

func (w *twriter) Fence() core.Fence { return w.fence }

func (w *twriter) Write(ctx context.Context, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error {
	w.mu.Lock()
	before, inside, twice := w.before, w.inside, w.twice
	w.mu.Unlock()
	if before != nil {
		if err := before(); err != nil {
			return err
		}
	}
	run := func() error {
		return w.e.db.FencedTx(ctx, org, w.fence, func(ctx context.Context, tx *store.OrgTx) error {
			if inside != nil {
				inside()
			}
			return fn(ctx, tx)
		})
	}
	if err := run(); err != nil {
		return err
	}
	if twice {
		return run()
	}
	return nil
}

// leader takes the lease and returns a writer for it.
func (e *henv) leader(t *testing.T) *twriter {
	t.Helper()
	return &twriter{e: e, fence: e.lease(t)}
}

// passBudget is the real time a test's pass gets. A test runs one pass and expects it to reach every
// organisation, which the default 1.5 s, a third of it for ingest, does not allow on a busy host
// (#784). A test about the budget itself sets d.o.Budget = defaultBudget once its setup passes are
// done.
const passBudget = 3 * time.Minute

// dispatcher returns a dispatcher on the env's clock with timing tm and its own registry.
func (e *henv) dispatcher(t *testing.T, tm Timing) (*Dispatcher, *prometheus.Registry) {
	t.Helper()
	reg := prometheus.NewRegistry()
	d, err := New(Options{DB: e.db, Clock: e.clock.Now, PublicURL: "https://dash.example.test", JobLifetime: 24 * time.Hour, Timing: tm,
		Logger: e.logger, Registerer: reg, Budget: passBudget})
	if err != nil {
		t.Fatal(err)
	}
	return d, reg
}

// pass runs one dispatch pass and fails the test on an error.
func (e *henv) pass(t *testing.T, d *Dispatcher, w writer) {
	t.Helper()
	if err := d.work(itestCtx(t), w); err != nil {
		t.Fatalf("pass: %v", err)
	}
}

// sent is one sent identity of an nflog row.
type sent struct {
	K string `json:"k"`
	S string `json:"s"`
	T int64  `json:"t"`
}

// nrow is an nflog row with its lineage.
type nrow struct {
	Lineage     string
	Seq         int
	Reason      string
	Firing      []sent
	Resolved    []sent
	Jobs        int
	WindowStart time.Time
	Closed      *time.Time
	Receiver    string
	Key         string
}

// nflog returns the organisation's nflog rows in insertion order (window, then lineage seq).
func (e *henv) nflog(t *testing.T, org core.OrgID) []nrow {
	t.Helper()
	rows, err := e.super.Rows(`SELECT n.lineage_id::text, n.seq::text, n.reason, n.firing::text, n.resolved::text, n.jobs::text,
		to_char(n.window_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
		coalesce(to_char(l.closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), ''), l.receiver::text, encode(n.idem_key, 'hex')
		FROM nflog n JOIN nflog_lineages l ON l.org_id = n.org_id AND l.id = n.lineage_id
		WHERE n.org_id = $1 ORDER BY n.window_start, n.sent_at, n.lineage_id, n.seq`, uuid.UUID(org))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]nrow, 0, len(rows))
	for _, r := range rows {
		x := nrow{Lineage: r[0], Reason: r[2], Receiver: r[8], Key: r[9]}
		x.Seq, _ = strconv.Atoi(r[1])
		x.Jobs, _ = strconv.Atoi(r[5])
		_ = json.Unmarshal([]byte(r[3]), &x.Firing)
		_ = json.Unmarshal([]byte(r[4]), &x.Resolved)
		x.WindowStart, _ = time.Parse("2006-01-02T15:04:05.000Z", r[6])
		if r[7] != "" {
			c, _ := time.Parse("2006-01-02T15:04:05.000Z", r[7])
			x.Closed = &c
		}
		out = append(out, x)
	}
	return out
}

// reasons lists the rows' reasons, skipping reset rows unless all.
func reasons(rows []nrow, all bool) string {
	var out []string
	for _, r := range rows {
		if r.Reason == "reset" && !all {
			continue
		}
		out = append(out, r.Reason)
	}
	return strings.Join(out, ",")
}

// job is a delivery job with its payload.
type job struct {
	Key          string
	ContactPoint string
	Payload      notify.Notification
}

// jobs returns the organisation's notification jobs in creation order.
func (e *henv) jobs(t *testing.T, org core.OrgID) []job {
	t.Helper()
	rows, err := e.super.Rows(`SELECT encode(idem_key, 'hex'), contact_point_id::text, payload::text FROM delivery_jobs
		WHERE org_id = $1 AND kind = 'notification' ORDER BY created_at, id`, uuid.UUID(org))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]job, 0, len(rows))
	for _, r := range rows {
		j := job{Key: r[0], ContactPoint: r[1]}
		if err := json.Unmarshal([]byte(r[2]), &j.Payload); err != nil {
			t.Fatal(err)
		}
		out = append(out, j)
	}
	return out
}

// firstOf lists the job payloads' reasons.
func jobReasons(js []job) string {
	out := make([]string, 0, len(js))
	for _, j := range js {
		out = append(out, j.Payload.Reason)
	}
	return strings.Join(out, ",")
}

// posted decodes the receiver's bodies.
func posted(t *testing.T, ps []notifytest.Post) []map[string]any {
	t.Helper()
	out := make([]map[string]any, 0, len(ps))
	for _, p := range ps {
		var m map[string]any
		if err := json.Unmarshal(p.Body, &m); err != nil {
			t.Fatalf("body %q: %v", p.Body, err)
		}
		out = append(out, m)
	}
	return out
}

// quiet waits d and fails when the receiver got more than n requests.
func (e *henv) quiet(t *testing.T, n int, d time.Duration) {
	t.Helper()
	time.Sleep(d)
	if got := e.rc.Count(); got != n {
		t.Fatalf("receiver got %d requests, want %d", got, n)
	}
}

func mustJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(b)
}

// keyHex is the hex alert key of rule's series lh.
func keyHex(rule uuid.UUID, lh byte) string {
	return hex.EncodeToString(append(rule[:], lhBytes(lh)...))
}

var errCrash = errors.New("itest: crash")

func fmtRows(rows []nrow) string {
	var b strings.Builder
	for _, r := range rows {
		fmt.Fprintf(&b, "%s#%d %s firing=%v resolved=%v jobs=%d w=%s closed=%v\n", r.Lineage[:8], r.Seq, r.Reason, r.Firing, r.Resolved, r.Jobs,
			r.WindowStart.Format("15:04:05.000"), r.Closed != nil)
	}
	return b.String()
}
