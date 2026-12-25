//go:build itest

package contacts_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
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
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/santhosh-tekuri/jsonschema/v6"
	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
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
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The contact-point itests (#600 §5): PostgreSQL 15 and 16 as pulsus_app, the real secret store
// with a KEK file, the gateway on httptest, and #572's worker with an egress exception for
// 127.0.0.0/8. Receivers are TLS httptest servers trusted through the integration's caCertPem, so
// http URLs stay refused (egress.allow_http off), as in production.

const cpRoute = "/api/dash/v1/alerting/contact-points"

// ntRoute is the template library's route (#628).
const ntRoute = "/api/dash/v1/alerting/notification-templates"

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

var registerOnce sync.Once

// registerNotifiers registers the kinds as serve's registerIntegrations does: webhook, Slack and
// push take http URLs exactly when the egress policy does, and Teams never. A worker is only ever
// started with the notifiers of its own policy (workerWith), so a test cannot pair a notifier that
// accepts http with a policy that refuses it (#767). PagerDuty's endpoints are the exception: the
// process-wide Events v2 stub (#754), which is plain http.
func registerNotifiers(t *testing.T, p egress.Policy) {
	t.Helper()
	notify.Register(webhook.New(webhook.Options{AllowHTTP: p.AllowHTTP, Tokens: contactsTokens}))
	notify.Register(slack.New(slack.Options{AllowHTTP: p.AllowHTTP}))
	notify.Register(teams.New(teams.Options{}))
	em, err := email.New(email.Options{})
	if err != nil {
		t.Fatal(err)
	}
	notify.Register(em)
	notify.Register(push.New(push.Options{AllowHTTP: p.AllowHTTP, PublicURL: "https://dash.example.test"}))
	ev := notifytest.PagerDutyEvents().EnqueueURL()
	notify.Register(pagerduty.New(pagerduty.Options{AllowHTTP: true, URLs: map[string]string{"us": ev, "eu": ev}}))
	// incident.io's host is the process-wide stand-in (#756).
	notify.Register(incidentio.New(incidentio.Options{AllowHTTP: true, Base: notifytest.IncidentSources().URL}))
	// Jira takes http URLs here for the plain stand-in (#757).
	notify.Register(jira.New(jira.Options{AllowHTTP: true}))
}

// loopbackPolicy is mode open with the env organisation's exception for 127.0.0.0/8.
func (e *env) loopbackPolicy(allowHTTP bool) egress.Policy {
	return egress.Policy{Mode: egress.ModeOpen, AllowHTTP: allowHTTP, Exceptions: map[core.OrgID][]netip.Prefix{e.org: {netip.MustParsePrefix("127.0.0.0/8")}}}
}

// contactsTokens is the registered webhook's OAuth2 token cache (#602).
var contactsTokens *oauth2cc.Cache

// envOpts: noKEK runs the service on a secret store without a KEK; pool bounds the service's
// pool (0 = 8); proxy routes the service's pool through a controllable TCP proxy.
type envOpts struct {
	pool  int32
	proxy bool
}

// env is one migrated database: the worker's pool, the service (on its own pool) behind the
// gateway, the secret store, captured logs and every response body.
type env struct {
	tdb    *storetest.TestDB
	db     *store.Db // the worker's and the test's pool
	svcDB  *store.Db // the service's pool
	org    core.OrgID
	ring   *secrets.Keyring
	sec    *secrets.Store
	logs   *syncBuffer
	logger *slog.Logger
	svc    *contacts.Service
	srv    *httptest.Server
	px     *proxy

	mu        sync.Mutex
	responses [][]byte
}

func newKeyring(t *testing.T) *secrets.Keyring {
	t.Helper()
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
	return ring
}

func newEnv(t *testing.T, c storetest.Cluster, o envOpts) *env {
	t.Helper()
	registerOnce.Do(func() {
		var err error
		if contactsTokens, err = oauth2cc.NewCache(oauth2cc.CacheOptions{}); err != nil {
			panic(err)
		}
	})
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	db, err := store.Open(itestCtx(t), tdb.AppURL, 12)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	org, err := uuid.Parse(storetest.QueryString(t, tdb.SuperURL, "SELECT bootstrap_org_id::text FROM install_state"))
	if err != nil {
		t.Fatal(err)
	}
	logs := &syncBuffer{}
	logger := slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	e := &env{tdb: tdb, db: db, org: core.OrgID(org), ring: newKeyring(t), logs: logs, logger: logger}
	e.sec = secrets.New(db, e.ring, logger)
	registerNotifiers(t, e.loopbackPolicy(false))
	svcURL := tdb.AppURL
	if o.proxy {
		e.px = newProxy(t, tdb.AppURL)
		svcURL = e.px.url
	}
	if o.pool == 0 {
		o.pool = 8
	}
	e.svcDB, err = store.Open(itestCtx(t), svcURL, o.pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.svcDB.Close)
	e.svc = contacts.New(e.svcDB, secrets.New(e.svcDB, e.ring, logger), logger, true, nil)
	e.srv = e.server(t, e.svc)
	return e
}

// server serves the gateway over svc for the env's organisation.
func (e *env) server(t *testing.T, svc core.ContactPoints) *httptest.Server {
	t.Helper()
	d := gateway.Deps{Logger: e.logger, ContactPoints: svc, Org: e.org}
	if lib, ok := svc.(core.NotificationTemplates); ok {
		d.NotificationTemplates = lib // the template library (#628)
	}
	srv := httptest.NewServer(gateway.New(d))
	t.Cleanup(srv.Close)
	return srv
}

// httptestServer serves the gateway over the env's service for another organisation.
func httptestServer(t *testing.T, e *env, org core.OrgID) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(gateway.New(gateway.Deps{Logger: e.logger, ContactPoints: e.svc, NotificationTemplates: e.svc, Org: org}))
	t.Cleanup(srv.Close)
	return srv
}

// resp is one answer of the gateway.
type resp struct {
	status  int
	header  http.Header
	raw     []byte
	body    map[string]any
	elapsed time.Duration
}

// call sends one request to srv; body is JSON text ("" = none) and kv are header pairs.
func (e *env) call(t *testing.T, srv *httptest.Server, method, path, body string, kv ...string) resp {
	t.Helper()
	req, err := http.NewRequestWithContext(itestCtx(t), method, srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i+1 < len(kv); i += 2 {
		req.Header.Set(kv[i], kv[i+1])
	}
	start := time.Now()
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer func() { _ = res.Body.Close() }()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	out := resp{status: res.StatusCode, header: res.Header, raw: raw, elapsed: time.Since(start)}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &out.body)
	}
	conform(t, method, path, out)
	e.mu.Lock()
	e.responses = append(e.responses, raw)
	e.mu.Unlock()
	return out
}

func (e *env) do(t *testing.T, method, path, body string, kv ...string) resp {
	t.Helper()
	return e.call(t, e.srv, method, path, body, kv...)
}

var (
	specOnce sync.Once
	specDoc  map[string]any
	specC    *jsonschema.Compiler
	specErr  error
	specMu   sync.Mutex
	compiled = map[string]*jsonschema.Schema{}
)

const specURL = "https://dash.example.test/openapi.json"

// spec loads api/openapi.yaml once (OpenAPI 3.1: its schemas are JSON Schema 2020-12).
func spec(t *testing.T) map[string]any {
	t.Helper()
	specOnce.Do(func() {
		b, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "api", "openapi.yaml"))
		if err != nil {
			specErr = err
			return
		}
		var doc any
		if err := yaml.Unmarshal(b, &doc); err != nil {
			specErr = err
			return
		}
		j, err := json.Marshal(doc)
		if err != nil {
			specErr = err
			return
		}
		if err := json.Unmarshal(j, &specDoc); err != nil {
			specErr = err
			return
		}
		inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(j))
		if err != nil {
			specErr = err
			return
		}
		specC = jsonschema.NewCompiler()
		specC.DefaultDraft(jsonschema.Draft2020)
		specErr = specC.AddResource(specURL, inst)
	})
	if specErr != nil {
		t.Fatalf("openapi.yaml: %v", specErr)
	}
	return specDoc
}

// compile compiles the schema at a JSON pointer of the spec.
func compile(t *testing.T, ptr string) *jsonschema.Schema {
	t.Helper()
	spec(t)
	specMu.Lock()
	defer specMu.Unlock()
	if s, ok := compiled[ptr]; ok {
		return s
	}
	s, err := specC.Compile(specURL + "#" + ptr)
	if err != nil {
		t.Fatalf("schema %s: %v", ptr, err)
	}
	compiled[ptr] = s
	return s
}

// templateOf maps a contact-point or template library request path to its OpenAPI path template.
func templateOf(path string) (string, bool) {
	if rest, ok := strings.CutPrefix(path, ntRoute); ok {
		switch {
		case rest == "":
			return ntRoute, true
		case strings.Count(rest, "/") == 1:
			return ntRoute + "/{name}", true
		}
		return "", false
	}
	rest := strings.TrimPrefix(path, cpRoute)
	if rest == path {
		return "", false
	}
	parts := strings.Split(strings.TrimPrefix(rest, "/"), "/")
	switch {
	case rest == "":
		return cpRoute, true
	case len(parts) == 1:
		return cpRoute + "/{uid}", true
	case len(parts) == 4 && parts[1] == "integrations" && parts[3] == "test":
		return cpRoute + "/{uid}/integrations/{integration}/test", true
	case len(parts) == 3 && parts[1] == "roles":
		return cpRoute + "/{uid}/roles/{role}", true
	}
	return "", false
}

// conform checks every contact-point answer against the response the OpenAPI operation declares
// for its method and status (#600 review r3, r4): a declared JSON body must be present and valid
// against that schema; a response declared without content (204) must be empty. The schema is
// never chosen from the body.
func conform(t *testing.T, method, path string, r resp) {
	t.Helper()
	tmpl, ok := templateOf(strings.SplitN(path, "?", 2)[0])
	if !ok {
		return
	}
	paths, _ := spec(t)["paths"].(map[string]any)
	op, _ := paths[tmpl].(map[string]any)[strings.ToLower(method)].(map[string]any)
	if op == nil {
		t.Errorf("%s %s: no operation %s %s in the spec", method, path, method, tmpl)
		return
	}
	responses, _ := op["responses"].(map[string]any)
	code := strconv.Itoa(r.status)
	declared, ok := responses[code].(map[string]any)
	if !ok {
		t.Errorf("%s %s: status %d is not declared by %v", method, path, r.status, op["operationId"])
		return
	}
	content, _ := declared["content"].(map[string]any)
	if _, isJSON := content["application/json"]; !isJSON {
		if len(r.raw) != 0 {
			t.Errorf("%s %s: %d declares no body, got %d bytes", method, path, r.status, len(r.raw))
		}
		return
	}
	if len(bytes.TrimSpace(r.raw)) == 0 {
		t.Errorf("%s %s: %d declares a JSON body, got none", method, path, r.status)
		return
	}
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(r.raw))
	if err != nil {
		t.Errorf("%s %s: answer is not JSON", method, path)
		return
	}
	esc := strings.NewReplacer("~", "~0", "/", "~1")
	ptr := "/paths/" + esc.Replace(tmpl) + "/" + strings.ToLower(method) + "/responses/" + code + "/content/application~1json/schema"
	if err := compile(t, ptr).Validate(inst); err != nil {
		t.Errorf("%s %s: %d answer does not conform to %v %s: %v\n%s", method, path, r.status, op["operationId"], code, err, r.raw)
	}
}

// errorOf is the envelope's code and hint reason.
func errorOf(r resp) (code, reason string) {
	m, _ := r.body["error"].(map[string]any)
	code, _ = m["code"].(string)
	h, _ := m["hint"].(map[string]any)
	reason, _ = h["reason"].(string)
	return code, reason
}

// fields are the envelope's fields as "pointer key".
func fields(r resp) []string {
	m, _ := r.body["error"].(map[string]any)
	fs, _ := m["fields"].([]any)
	var out []string
	for _, f := range fs {
		x, _ := f.(map[string]any)
		p, _ := x["pointer"].(string)
		k, _ := x["message_key"].(string)
		out = append(out, p+" "+k)
	}
	return out
}

func contains(xs []string, x string) bool {
	for _, y := range xs {
		if y == x {
			return true
		}
	}
	return false
}

// dump is every row of the five tables as JSON, the logs and every response: the haystacks of the
// secret checks.
func (e *env) dump(t *testing.T) [][]byte {
	t.Helper()
	var b bytes.Buffer
	for _, table := range []string{"contact_points", "secrets", "audit_events", "delivery_jobs", "notification_deliveries"} {
		for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT row_to_json(x)::text FROM "+table+" x") {
			b.WriteString(strings.Join(r, "|"))
			b.WriteByte('\n')
		}
	}
	out := [][]byte{b.Bytes(), e.logs.Bytes()}
	e.mu.Lock()
	out = append(out, e.responses...)
	e.mu.Unlock()
	return out
}

// count runs a count query as the superuser.
func (e *env) count(t *testing.T, sql string, args ...any) int64 {
	t.Helper()
	return storetest.QueryInt(t, e.tdb.SuperURL, sql, args...)
}

// audits are the organisation's audit actions in chain order.
func (e *env) audits(t *testing.T) []string {
	t.Helper()
	var out []string
	for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT action FROM audit_events WHERE org_id = $1 ORDER BY at, id", uuid.UUID(e.org)) {
		out = append(out, r[0])
	}
	return out
}

// running is a started worker.
type running struct {
	w      *notify.Worker
	cancel context.CancelFunc
	done   chan struct{}
	once   sync.Once
}

func (r *running) stop() {
	r.once.Do(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = r.w.Shutdown(ctx)
		r.cancel()
		<-r.done
	})
}

// worker starts #572's delivery worker on the env's direct pool.
func (e *env) worker(t *testing.T) *running { return e.workerOn(t, e.db, 4, nil) }

// workerOn starts a worker on db with n runs and the worker hook at (nil: none).
func (e *env) workerOn(t *testing.T, db *store.Db, n int, at func(notify.HookPoint, *notify.HookInfo) bool) *running {
	t.Helper()
	return e.workerWith(t, db, n, at, e.loopbackPolicy(false), nil)
}

// workerWith is workerOn under the egress policy p, with the notifiers p gives and the resolver res
// (nil: the system's).
func (e *env) workerWith(t *testing.T, db *store.Db, n int, at func(notify.HookPoint, *notify.HookInfo) bool, p egress.Policy, res egress.Resolver) *running {
	t.Helper()
	registerNotifiers(t, p)
	opts := notify.Options{DB: db, Secrets: secrets.New(db, e.ring, e.logger), Egress: egress.New(p, egress.Options{Resolver: res}), Templates: templates.New(), Workers: n, Poll: 200 * time.Millisecond,
		PublicURL: "https://dash.example.test", Version: "1.0.0-test", Logger: e.logger, Registerer: prometheus.NewRegistry(),
		Rand: func() float64 { return 0 }}
	if db == e.db {
		opts.Secrets = e.sec
	}
	notify.SetHooks(&opts, at, nil)
	w, err := notify.NewWorker(opts)
	if err != nil {
		t.Fatalf("NewWorker: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	r := &running{w: w, cancel: cancel, done: make(chan struct{})}
	go func() {
		defer close(r.done)
		w.Run(ctx)
	}()
	t.Cleanup(r.stop)
	return r
}

// req is one request a receiver got; cancelled is when its context ended before the answer
// (zero when it did not).
type req struct {
	at        time.Time
	header    http.Header
	body      []byte
	cancelled time.Time
}

// receiver is a TLS httptest server whose answer to the i-th request (from 0) is answer(i, w, r).
type receiver struct {
	*httptest.Server
	mu   sync.Mutex
	reqs []*req
}

func newReceiver(t *testing.T, answer func(i int, w http.ResponseWriter, r *http.Request)) *receiver {
	t.Helper()
	rc := &receiver{}
	rc.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		x := &req{at: time.Now(), header: r.Header.Clone(), body: b}
		rc.mu.Lock()
		i := len(rc.reqs)
		rc.reqs = append(rc.reqs, x)
		rc.mu.Unlock()
		answer(i, w, r)
		if r.Context().Err() != nil {
			rc.mu.Lock()
			x.cancelled = time.Now()
			rc.mu.Unlock()
		}
	}))
	t.Cleanup(rc.Close)
	return rc
}

// hang waits until the request is cancelled or d passes, then answers 200.
func hang(d time.Duration) func(int, http.ResponseWriter, *http.Request) {
	return func(_ int, w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(d):
			w.WriteHeader(http.StatusOK)
		}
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
	out := make([]req, 0, len(rc.reqs))
	for _, r := range rc.reqs {
		out = append(out, *r)
	}
	return out
}

// pemOf is the receiver's certificate as PEM: the integration's caCertPem.
func (rc *receiver) pemOf() string {
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: rc.Certificate().Raw}))
}

// urlOf pads the receiver's URL with a path to n characters.
func (rc *receiver) urlOf(t *testing.T, n int) string {
	t.Helper()
	u := rc.URL + "/h"
	if len(u) > n {
		t.Fatalf("receiver URL %d characters, want at most %d", len(u), n)
	}
	return u + strings.Repeat("x", n-len(u))
}

// waitFor polls cond every 20 ms until it holds or d passes.
func waitFor(t *testing.T, d time.Duration, what string, cond func() bool) {
	t.Helper()
	end := time.Now().Add(d)
	for !cond() {
		if time.Now().After(end) {
			t.Fatalf("timed out after %v waiting for %s", d, what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// proxy forwards TCP to Postgres; freeze stops every byte in both directions until thaw, and
// holdReplies holds the server's bytes for d from now.
type proxy struct {
	url string
	mu  sync.Mutex
	// frozen and holdUntil gate every forwarded chunk; changed signals a change.
	frozen    bool
	holdUntil time.Time
	changed   chan struct{}
	conns     sync.Map // client side → server side
}

func newProxy(t *testing.T, target string) *proxy {
	t.Helper()
	upstream := hostOf(target)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &proxy{changed: make(chan struct{})}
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
		p.thaw()
		conns.Range(func(k, v any) bool {
			_ = k.(net.Conn).Close()
			_ = v.(net.Conn).Close()
			return true
		})
	})
	p.url = strings.Replace(target, upstream, ln.Addr().String(), 1)
	return p
}

// hostOf is the host:port of a postgres:// URL.
func hostOf(target string) string {
	rest := target[strings.LastIndex(target, "@")+1:]
	return rest[:strings.IndexAny(rest, "/?")]
}

// pipe copies src to dst, each chunk after the gate opens; reply marks the server's direction.
func (p *proxy) pipe(dst, src net.Conn, reply bool) {
	defer func() { _ = dst.Close(); _ = src.Close() }()
	buf := make([]byte, 32<<10)
	for {
		n, err := src.Read(buf)
		if n > 0 {
			p.gate(reply)
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (p *proxy) gate(reply bool) {
	for {
		p.mu.Lock()
		frozen, until, ch := p.frozen, p.holdUntil, p.changed
		p.mu.Unlock()
		wait := time.Until(until)
		switch {
		case frozen:
			<-ch
		case reply && wait > 0:
			select {
			case <-ch:
			case <-time.After(wait):
			}
		default:
			return
		}
	}
}

func (p *proxy) set(fn func()) {
	p.mu.Lock()
	fn()
	close(p.changed)
	p.changed = make(chan struct{})
	p.mu.Unlock()
}

// drop closes every connection open now (new ones are still accepted).
func (p *proxy) drop() {
	p.conns.Range(func(k, v any) bool {
		_ = k.(net.Conn).Close()
		_ = v.(net.Conn).Close()
		p.conns.Delete(k)
		return true
	})
}

func (p *proxy) freeze()                     { p.set(func() { p.frozen = true }) }
func (p *proxy) thaw()                       { p.set(func() { p.frozen, p.holdUntil = false, time.Time{} }) }
func (p *proxy) holdReplies(d time.Duration) { p.set(func() { p.holdUntil = time.Now().Add(d) }) }
