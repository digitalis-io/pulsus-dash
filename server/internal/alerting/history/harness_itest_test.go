//go:build itest

package history_test

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/zeebo/xxh3"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The state and history itests (#576 §5): PostgreSQL 15 and 16 as pulsus_app, the real secret
// store with a KEK file, the redaction loader, the history service behind the gateway on a
// settable clock, and, where a test drives the evaluator, a leader with a scripted source.

func itestCtx(t testing.TB) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// clock is a settable clock shared by the evaluator, the service and the gateway.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) Set(t time.Time) {
	c.mu.Lock()
	c.t = t
	c.mu.Unlock()
}

// base is 10:10 UTC tomorrow: inside the leaves the maintenance created from the real date.
var base = func() time.Time {
	y, m, d := time.Now().UTC().Date()
	return time.Date(y, m, d+1, 10, 10, 0, 0, time.UTC)
}()

// henv is one migrated database with the history service behind the gateway.
type henv struct {
	tdb    *storetest.TestDB
	db     *store.Db
	org    core.OrgID
	sec    *secrets.Store
	pol    redact.Loader
	svc    *history.Service
	rules  *rules.Service
	h      http.Handler
	clock  *clock
	super  *storetest.Session
	kek    string
	logger *slog.Logger
}

type envOpts struct {
	conns int32
}

func newHEnv(t *testing.T, c storetest.Cluster, o ...envOpts) *henv {
	t.Helper()
	opts := envOpts{conns: 16}
	if len(o) > 0 && o[0].conns > 0 {
		opts = o[0]
	}
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	db, err := store.Open(itestCtx(t), tdb.AppURL, opts.conns)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	st, err := db.InstallState(itestCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.DiscardHandler)
	e := &henv{tdb: tdb, db: db, org: st.BootstrapOrg, clock: &clock{t: base}, super: storetest.OpenSession(t, tdb.SuperURL), logger: logger}
	e.kek = writeKEK(t)
	e.sec = e.newSecrets(t, db)
	if e.pol, err = redact.NewLoader(redact.LoaderOptions{}); err != nil {
		t.Fatal(err)
	}
	e.svc = e.newService(db, e.sec)
	e.rules = rules.New(db, nil)
	e.h = gateway.New(gateway.Deps{AlertHistory: e.svc, AlertRules: e.rules, Org: e.org, Now: e.clock.Now})
	return e
}

// writeKEK writes a random KEK file and returns its path.
func writeKEK(t *testing.T) string {
	t.Helper()
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), "kek")
	if err := os.WriteFile(p, []byte(base64.StdEncoding.EncodeToString(key)), 0o400); err != nil {
		t.Fatal(err)
	}
	return p
}

// newSecrets is a secret store over db with the env's KEK, as serve builds it.
func (e *henv) newSecrets(t *testing.T, db *store.Db) *secrets.Store {
	t.Helper()
	cfgPath := filepath.Join(t.TempDir(), "pulsus-dash.yaml")
	if err := os.WriteFile(cfgPath, []byte("kek:\n  provider: file\n  key_ref: file:"+e.kek+"\n"), 0o600); err != nil {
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
	return secrets.New(db, ring, e.logger)
}

// newService is another replica's history service over db and sec, on the env's clock.
func (e *henv) newService(db *store.Db, sec *secrets.Store) *history.Service {
	pol, _ := redact.NewLoader(redact.LoaderOptions{})
	s := history.New(db, pol, sec)
	history.SetNow(s, e.clock.Now)
	return s
}

// handler is a gateway over svc on the env's clock.
func (e *henv) handler(svc core.AlertHistory) http.Handler {
	return gateway.New(gateway.Deps{AlertHistory: svc, AlertRules: e.rules, Org: e.org, Now: e.clock.Now})
}

func (e *henv) rc() *core.RequestCtx {
	return &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-history", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
}

// resp is one answer of the gateway.
type resp struct {
	status int
	header http.Header
	raw    []byte
	body   map[string]any
}

func (r resp) items() []map[string]any {
	xs, _ := r.body["items"].([]any)
	out := make([]map[string]any, 0, len(xs))
	for _, x := range xs {
		m, _ := x.(map[string]any)
		out = append(out, m)
	}
	return out
}

func (r resp) next() string { s, _ := r.body["nextCursor"].(string); return s }

// reason is an error answer's hint.reason, or its single field's message key.
func (r resp) reason() string {
	e, _ := r.body["error"].(map[string]any)
	if h, ok := e["hint"].(map[string]any); ok {
		if s, ok := h["reason"].(string); ok {
			return s
		}
	}
	if fs, ok := e["fields"].([]any); ok && len(fs) == 1 {
		m, _ := fs[0].(map[string]any)
		s, _ := m["message_key"].(string)
		return s
	}
	return ""
}

func get(t *testing.T, h http.Handler, path string, hdr ...string) resp {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	out := resp{status: rec.Code, header: rec.Header(), raw: rec.Body.Bytes()}
	if len(out.raw) > 0 {
		_ = json.Unmarshal(out.raw, &out.body)
	}
	return out
}

// pages follows nextCursor from path until the last page and returns every item; each page must
// answer 200.
func pages(t *testing.T, h http.Handler, path string) []map[string]any {
	t.Helper()
	var out []map[string]any
	sep := "?"
	if strings.Contains(path, "?") {
		sep = "&"
	}
	p := path
	for i := 0; ; i++ {
		r := get(t, h, p)
		if r.status != http.StatusOK {
			t.Fatalf("page %d of %s: %d %s", i, path, r.status, r.raw)
		}
		out = append(out, r.items()...)
		c := r.next()
		if c == "" {
			return out
		}
		if i > 10_000 {
			t.Fatal("no last page")
		}
		p = path + sep + "cursor=" + c
	}
}

func ms(t time.Time) string { return strconv.FormatInt(t.UnixMilli(), 10) }

// spec is a threshold rule on query A above 0, interval 1 min, severity SEV2.
func spec(title string) rulespec.Rule {
	op, v, ref := "above", 0.0, "A"
	return rulespec.Rule{Title: title, OwnerTeam: "team", Kind: "threshold",
		Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: "up"}},
		Condition: rulespec.Condition{Type: "threshold", Ref: &ref, Op: &op, Value: &v},
		Interval:  "1m", For: "0", Severity: "SEV2"}
}

// createRule saves s and returns the rule's id and uid.
func (e *henv) createRule(t *testing.T, s rulespec.Rule) (uuid.UUID, string) {
	t.Helper()
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	r, err := e.rules.CreateRule(itestCtx(t), e.rc(), b)
	if err != nil {
		t.Fatalf("create rule: %v", err)
	}
	return uuid.MustParse(e.super.String("SELECT id::text FROM alert_rules WHERE uid = $1", r.UID)), r.UID
}

// setPaused pauses or resumes a rule through the rule service.
func (e *henv) setPaused(t *testing.T, uid string, p core.Pause) {
	t.Helper()
	etag, _ := strconv.ParseInt(e.super.String("SELECT etag::text FROM alert_rules WHERE uid = $1", uid), 10, 64)
	if _, err := e.rules.SetPaused(itestCtx(t), e.rc(), uid, etag, p); err != nil {
		t.Fatalf("pause %v: %v", p, err)
	}
}

// deleteRule soft-deletes a rule through the rule service.
func (e *henv) deleteRule(t *testing.T, uid string) {
	t.Helper()
	etag, _ := strconv.ParseInt(e.super.String("SELECT etag::text FROM alert_rules WHERE uid = $1", uid), 10, 64)
	if err := e.rules.DeleteRule(itestCtx(t), e.rc(), uid, etag); err != nil {
		t.Fatalf("delete rule: %v", err)
	}
}

// lh is a labels_hash from a number.
func lh(n uint64) [8]byte {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], n)
	return b
}

// instanceRow is an alert_instances row the tests write directly.
type instanceRow struct {
	rule   uuid.UUID
	hash   [8]byte
	labels map[string]string
	state  string
	value  *float64
	flags  int
	since  time.Time
}

func (e *henv) insertInstance(t *testing.T, r instanceRow) {
	t.Helper()
	labels, _ := json.Marshal(r.labels)
	if r.since.IsZero() {
		r.since = base
	}
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
		last_eval_at, last_value, flags, fencing, eval_state, history_since)
		SELECT org_id, id, $2, $3::jsonb, $3::jsonb, $4, $5, $5, $6, $7, 1, '{}'::jsonb, $5 FROM alert_rules WHERE id = $1`,
		r.rule, r.hash[:], string(labels), r.state, r.since, r.value, r.flags)
}

// transitionRow is an alert_transitions row the tests write directly.
type transitionRow struct {
	rule        uuid.UUID
	hash        [8]byte
	at          time.Time
	kind        string
	from, to    string
	flagsBefore int
	flagsAfter  int
	labels      map[string]string
}

func (e *henv) insertTransitions(t *testing.T, rs ...transitionRow) {
	t.Helper()
	for _, r := range rs {
		labels, _ := json.Marshal(r.labels)
		if r.kind == "" {
			r.kind = "state"
		}
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind,
			from_state, to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
			SELECT org_id, 13, $2, gen_random_uuid(), id, head_version, $3, $4, nullif($5, ''), $6, $2, $7, $8, 'SEV2',
			  (SELECT b.id FROM tenant_bindings b LIMIT 1), $9::jsonb, 1, 'ok' FROM alert_rules WHERE id = $1`,
			r.rule, r.at, r.hash[:], r.kind, r.from, r.to, r.flagsBefore, r.flagsAfter, string(labels))
	}
}

// The evaluator.

var itestLease = lease.Params{TTL: 6 * time.Second, Renew: time.Second, Poll: 500 * time.Millisecond}

// evalNode is one leader with an evaluator over a scripted source on the env's clock.
type evalNode struct {
	cancel context.CancelFunc
	done   chan struct{}
	cand   *leader.Candidate
	once   sync.Once
	stop   func() // shuts the leader down (also at the test's end)
}

func (e *henv) startEval(t *testing.T, src *evaltest.FakeSource, wrap ...func(leader.FencedDB) leader.FencedDB) *evalNode {
	t.Helper()
	db, err := store.Open(itestCtx(t), e.tdb.AppURL, 8)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	if err := db.UseLeaseURL(itestCtx(t), e.tdb.AppURL); err != nil {
		t.Fatal(err)
	}
	self := core.Member{Instance: uuid.New(), Name: "itest", Version: "test", Roles: []string{"all"}, StartedAt: time.Now()}
	l := lease.New(lease.FromDB(db), core.JobAlertingLeader, self.Instance, itestLease, lease.Options{Logger: e.logger})
	ev := eval.New(eval.Options{DB: db, Source: src, Clock: e.clock.Now, Refresh: time.Second, Logger: e.logger})
	n := &evalNode{done: make(chan struct{})}
	var fenced leader.FencedDB = db
	for _, w := range wrap {
		fenced = w(fenced)
	}
	n.cand = leader.New(leader.Deps{DB: db, Fenced: fenced, Lease: l, Org: e.org, Work: ev.Work, Self: self, Logger: e.logger})
	ctx, cancel := context.WithCancel(context.Background())
	n.cancel = cancel
	go ev.Run(ctx)
	go func() { defer close(n.done); n.cand.Run(ctx) }()
	n.stop = func() {
		n.once.Do(func() {
			sctx, scancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = n.cand.Shutdown(sctx)
			scancel()
			cancel()
			<-n.done
			src.Release()
		})
	}
	t.Cleanup(n.stop)
	return n
}

// newest is a rule's newest tick at or before t on its grid (interval iv).
func newest(id uuid.UUID, iv time.Duration, t time.Time) time.Time {
	ivms := iv.Milliseconds()
	off := time.Duration(xxh3.Hash(id[:])%uint64(ivms)) * time.Millisecond //nolint:gosec // ivms > 0
	m := t.Add(-off).UnixMilli()
	q := m / ivms
	return time.UnixMilli(q * ivms).Add(off).UTC()
}

// stepTo sets the clock to base + k min and waits until each rule's newest tick is evaluated.
func (e *henv) stepTo(t *testing.T, k int, ids ...uuid.UUID) time.Time {
	t.Helper()
	now := base.Add(time.Duration(k) * time.Minute)
	e.clock.Set(now)
	for _, id := range ids {
		want := newest(id, time.Minute, now)
		end := time.Now().Add(30 * time.Second)
		for {
			got := e.super.String("SELECT coalesce((extract(epoch FROM last_eval_at) * 1000)::bigint::text, '0') FROM alert_rules WHERE id = $1", id)
			if n, _ := strconv.ParseInt(got, 10, 64); n >= want.UnixMilli() {
				break
			}
			if time.Now().After(end) {
				t.Fatalf("rule %v: tick %v not evaluated within 30 s (last %s)", id, want, got)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	return now
}

// answer is a scripted source answer: one series per label set with value v.
func answer(v float64, sets ...string) eval.Answer {
	var out eval.Answer
	for _, s := range sets {
		out.Series = append(out.Series, eval.Series{Labels: []keyhash.Label{{Name: "job", Value: s}}, Value: v})
	}
	return out
}
