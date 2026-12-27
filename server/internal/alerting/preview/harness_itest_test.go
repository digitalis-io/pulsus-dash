//go:build itest

package preview_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"crypto/ecdh"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/dispatch"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/preview"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/email"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/push"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/slack"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webhook"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The notification preview's itests (itest:notification-preview-parity, #709 §5): real Postgres
// (PG 15 and 16), the real secret store with a KEK file, the worker freezing past jobs, the
// gateway's route over the real rule, contact point, policy and preview services.

// clock is the fixture's time for the worker and the preview: 2026-01-01T00:30Z.
var clock = time.Date(2026, 1, 1, 0, 30, 0, 0, time.UTC)

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// padKey is the annotation that makes the test notifiers pad a body to its exact size with a
// byte: "<size>:<byte>", appended after the body (for email, the message's epilogue).
// The real notifiers bound their bodies below the preview's limits (the email message at 4 MiB
// with its frame on top only past the template limits), so the size tests reach them this way.
const padKey = "x_test_pad"

func padOf(n *notify.Notification) (int, byte, bool) {
	v, ok := n.CommonAnnotations[padKey]
	if !ok {
		return 0, 0, false
	}
	i := strings.IndexByte(v, ':')
	size, err := strconv.Atoi(v[:i])
	if err != nil || i+2 != len(v) {
		return 0, 0, false
	}
	return size, v[i+1], true
}

// padWebhook is the webhook notifier whose body is padded on padKey.
type padWebhook struct{ *webhook.Notifier }

func (p padWebhook) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, pol redact.Policy) (notify.RenderResult, error) {
	res, err := p.Notifier.Render(rn, dc, pol)
	if size, c, ok := padOf(&rn.Notification); ok && err == nil && size > len(res.Body) {
		res.Body = append(res.Body, bytes.Repeat([]byte{c}, size-len(res.Body))...)
	}
	return res, err
}

// padEmail is the email notifier whose stored body is padded to its size on padKey after the
// message's closing boundary (an epilogue a reader ignores).
type padEmail struct{ *email.Notifier }

func (p padEmail) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, pol redact.Policy) (notify.RenderResult, error) {
	res, err := p.Notifier.Render(rn, dc, pol)
	if size, c, ok := padOf(&rn.Notification); ok && err == nil && size > len(res.Body) {
		res.Body = append(res.Body, bytes.Repeat([]byte{c}, size-len(res.Body))...)
	}
	return res, err
}

var registerOnce sync.Once

func registerAll() {
	registerOnce.Do(func() {
		notify.Register(padWebhook{webhook.New(webhook.Options{AllowHTTP: true})})
		notify.Register(slack.New(slack.Options{AllowHTTP: true}))
		em, err := email.New(email.Options{AllowPlainSMTP: true})
		if err != nil {
			panic(err)
		}
		notify.Register(padEmail{em})
		notify.Register(push.New(push.Options{AllowHTTP: true, PublicURL: "https://dash.example.test"}))
	})
}

// fakeAuthz is the test authoriser: every rule readable unless readable is set, every team
// writable unless denied.
type fakeAuthz struct {
	mu       sync.Mutex
	denied   map[string]bool
	readable *core.RuleSet
}

func (a *fakeAuthz) ReadableRules(context.Context, *core.RequestCtx) (core.RuleSet, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.readable == nil {
		return core.AllRules, nil
	}
	return *a.readable, nil
}

func (a *fakeAuthz) RuleAllowed(_ context.Context, _ *core.RequestCtx, p core.Permission, r core.RuleAuthzRef) (bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if p == core.PermRuleWrite {
		return !a.denied[r.OwnerTeam], nil
	}
	return a.readable == nil || a.readable.All || slices.Contains(a.readable.IDs, r.ID), nil
}

func (a *fakeAuthz) TeamRulesWritable(_ context.Context, _ *core.RequestCtx, team string) (bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return !a.denied[team], nil
}

// Holds lets every route through: the tests ask about the rule and the board.
func (*fakeAuthz) Holds(context.Context, *core.RequestCtx, core.Permission) (bool, error) {
	return true, nil
}

func (a *fakeAuthz) BoardAllowed(context.Context, *core.RequestCtx, core.Permission, string) (bool, error) {
	return true, nil
}

func (a *fakeAuthz) deny(team string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.denied == nil {
		a.denied = map[string]bool{}
	}
	a.denied[team] = true
}

func (a *fakeAuthz) only(ids ...uuid.UUID) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.readable = &core.RuleSet{IDs: ids, OwnerTeams: make([]string, len(ids))}
}

// fakeResolver maps every test host to loopback.
type fakeResolver struct{}

func (fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
}

// envOpts are an env's seams: the redaction loader (nil: a real one), the template engine (nil:
// a new one), the hook after the routing.
type envOpts struct {
	loader        redact.Loader
	templates     notify.Renderer
	afterSimulate func()
}

// env is one migrated database with the services and the gateway over them.
type env struct {
	tdb    *storetest.TestDB
	db     *store.Db
	org    core.OrgID
	sec    *secrets.Store
	eg     *egress.Client
	tpl    *templates.Engine
	render notify.Renderer
	cps    *contacts.Service
	pols   *policy.Service
	rules  *rules.Service
	az     *fakeAuthz
	srv    *httptest.Server
	hook   *httptest.Server
	rc     *core.RequestCtx
	logger *slog.Logger

	wmu    sync.Mutex
	worker *notify.Worker
	at     time.Time // the preview's clock (the worker's stays at clock)

	afterSimulate func()
}

// previewsFor is a preview service of the env with the redaction loader.
func (e *env) previewsFor(t *testing.T, loader redact.Loader) *preview.Service {
	t.Helper()
	svc, err := preview.New(preview.Options{DB: e.db, Secrets: e.sec, Templates: e.render, Redaction: loader, Policies: e.pols,
		PublicURL: "https://dash.example.test", Now: e.now, Logger: e.logger, AfterSimulate: e.afterSimulate})
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

// now is the preview's clock.
func (e *env) now() time.Time {
	e.wmu.Lock()
	defer e.wmu.Unlock()
	return e.at
}

// advance moves the preview's clock.
func (e *env) advance(d time.Duration) {
	e.wmu.Lock()
	defer e.wmu.Unlock()
	e.at = e.at.Add(d)
}

func newEnv(t *testing.T, c storetest.Cluster, o envOpts) *env {
	t.Helper()
	registerAll()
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
	org := core.OrgID(uuid.MustParse(storetest.QueryString(t, tdb.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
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
	logger := slog.New(slog.DiscardHandler)
	e := &env{tdb: tdb, db: db, org: org, sec: secrets.New(db, ring, logger), tpl: templates.New(), az: &fakeAuthz{}, logger: logger, at: clock,
		rc: &core.RequestCtx{Org: org, Actor: core.LocalActor(), RequestID: "itest", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}}
	e.render = e.tpl
	if o.templates != nil {
		e.render = o.templates
	}
	e.eg = egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true,
		Exceptions: map[core.OrgID][]netip.Prefix{org: {netip.MustParsePrefix("127.0.0.0/8")}}}, egress.Options{Resolver: fakeResolver{}})
	e.hook = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(e.hook.Close)
	e.cps = contacts.New(db, e.sec, logger, true, e.tpl)
	e.pols = policy.NewService(policy.Options{DB: db, Logger: logger})
	e.rules = rules.NewWith(db, logger, rules.Options{Authz: e.az})
	loader := o.loader
	if loader == nil {
		if loader, err = redact.NewLoader(redact.LoaderOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	e.afterSimulate = o.afterSimulate
	svc := e.previewsFor(t, loader)
	e.srv = httptest.NewServer(gateway.New(gateway.Deps{Logger: logger, AlertRules: e.rules, AlertPreviews: svc, Authz: e.az, Org: org}))
	t.Cleanup(e.srv.Close)
	return e
}

// startWorker runs a delivery worker on the fixture's clock (once per env).
func (e *env) startWorker(t *testing.T) {
	t.Helper()
	e.wmu.Lock()
	defer e.wmu.Unlock()
	if e.worker != nil {
		return
	}
	w, err := notify.NewWorker(notify.Options{DB: e.db, Secrets: e.sec, Egress: e.eg, Templates: e.render, Workers: 2, Poll: 100 * time.Millisecond,
		PublicURL: "https://dash.example.test", Version: "1.0.0-test", Logger: e.logger, Registerer: prometheus.NewRegistry(),
		Rand: func() float64 { return 0 }, Now: func() time.Time { return clock }})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		w.Run(ctx)
	}()
	t.Cleanup(func() {
		sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer scancel()
		_ = w.Shutdown(sctx)
		cancel()
		<-done
	})
	e.worker = w
}

// value is a secret slot's input.
func value(v string) map[string]string { return map[string]string{"value": v} }

// integ is one integration of a contact point body.
func integ(uid, kind string, settings map[string]any) map[string]any {
	return map[string]any{"uid": uid, "kind": kind, "settings": settings}
}

// webhookI, slackI, emailI and pushI are the fixture's integrations.
func (e *env) webhookI(uid string) map[string]any {
	return integ(uid, "webhook", map[string]any{"url": value(e.hook.URL + "/" + uid)})
}

func (e *env) slackI(uid string) map[string]any {
	return integ(uid, "slack", map[string]any{"url": value(e.hook.URL + "/services/" + uid)})
}

func emailI(uid string) map[string]any {
	return integ(uid, "email", map[string]any{"host": "smtp.x.test", "port": 1, "security": "none", "from": "a@x.test", "to": []string{"b@x.test"}})
}

func (e *env) pushI(t *testing.T, uid string) map[string]any {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	p256dh := base64.RawURLEncoding.EncodeToString(k.PublicKey().Bytes())
	auth := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 16))
	return integ(uid, "push", map[string]any{"subscription": map[string]any{"endpoint": value(e.hook.URL + "/push/" + uid),
		"keys": map[string]any{"p256dh": value(p256dh), "auth": value(auth)}}, "urgency": "auto"})
}

// contactPoint creates a contact point through the service: its integrations, its text override
// ("" none) and its delivery (nil: the default).
func (e *env) contactPoint(t *testing.T, uid, text string, delivery map[string]any, integs ...map[string]any) uuid.UUID {
	t.Helper()
	body := map[string]any{"uid": uid, "name": "CP " + uid, "integrations": integs}
	if delivery != nil {
		body["delivery"] = delivery
	}
	if text != "" {
		body["templates"] = map[string]any{"text": text}
	}
	raw, _ := json.Marshal(body)
	if _, err := e.cps.CreateContactPoint(itestCtx(t), e.rc, raw); err != nil {
		t.Fatalf("contact point %s: %v", uid, err)
	}
	return uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE uid = $1 AND org_id = $2", uid, uuid.UUID(e.org)))
}

// setText writes a contact point's text override as stored, unchecked (a save would refuse it).
func (e *env) setText(t *testing.T, uid, text string) {
	t.Helper()
	b, _ := json.Marshal(map[string]string{"text": text})
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET templates = $2::jsonb, version = version + 1 WHERE uid = $1", uid, string(b))
}

// setDisabled disables an integration of a contact point in place.
func (e *env) setDisabled(t *testing.T, cp, uid string) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET integrations = (SELECT jsonb_agg(CASE WHEN i->>'uid' = $2
		THEN i || '{"disabled":true}' ELSE i END) FROM jsonb_array_elements(integrations) i) WHERE uid = $1`, cp, uid)
}

// putTemplate writes the library entry name: a new row, or the next version.
func (e *env) putTemplate(t *testing.T, name, body string) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_templates (org_id, name, id, body, version) VALUES ($1, $2, gen_random_uuid(), $3, 1)
		ON CONFLICT (org_id, name) DO UPDATE SET body = EXCLUDED.body, version = notification_templates.version + 1, updated_at = now()`,
		uuid.UUID(e.org), name, body)
}

// footer is the library entry footer at a mark.
func footer(mark string) string { return `{{ define "footer" }}` + mark + `{{ end }}` }

// route saves tree as the next policy version and makes it the routed one.
func (e *env) route(t *testing.T, ifMatch int64, tree string) {
	t.Helper()
	res, err := e.pols.Save(itestCtx(t), e.rc, ifMatch, []byte(tree))
	if err != nil {
		t.Fatalf("policy: %v", err)
	}
	dsp := storetest.OpenSession(t, e.tdb.SuperURL)
	dsp.String("SELECT set_config('pulsus.dispatcher', '2', false)")
	dsp.String(`INSERT INTO dispatch_state (org_id, enabled_at, policy_version) VALUES ($1, now(), $2)
		ON CONFLICT (org_id) DO UPDATE SET policy_version = EXCLUDED.policy_version RETURNING 'ok'`, uuid.UUID(e.org), res.View.Version)
}

// teamTree routes team=<team> to the contact point cp (continue: every matching route).
func teamTree(routes ...[3]string) string {
	var rs []string
	for _, r := range routes {
		rs = append(rs, fmt.Sprintf(`{"name":%q,"matchers":[{"name":%q,"op":"=","value":%q}],"receiver":%q,"continue":true,"routes":[]}`,
			r[0]+"-"+r[2], r[0], r[1], r[2]))
	}
	return `{"groupBy":["alertname","team"],"routes":[` + strings.Join(rs, ",") + `]}`
}

// ruleSpec is a valid rule spec.
func ruleSpec(title, team, severity string, labels, annotations map[string]string) []byte {
	m := map[string]any{"title": title, "ownerTeam": team, "kind": "threshold", "severity": severity, "interval": "1m", "for": "0",
		"queries":   []any{map[string]any{"ref": "A", "lang": "promql", "text": "up"}},
		"condition": map[string]any{"type": "threshold", "ref": "A", "op": "above", "value": 1}}
	if labels != nil {
		m["labels"] = labels
	}
	if annotations != nil {
		m["annotations"] = annotations
	}
	b, _ := json.Marshal(m)
	return b
}

// rule is a saved rule.
type rule struct {
	ID              uuid.UUID
	UID, Title, Sev string
	Annotations     map[string]string
}

func (e *env) rule(t *testing.T, title, team, severity string, labels, annotations map[string]string) rule {
	t.Helper()
	r, err := e.rules.CreateRule(itestCtx(t), e.rc, ruleSpec(title, team, severity, labels, annotations))
	if err != nil {
		t.Fatalf("rule %s: %v", title, err)
	}
	return rule{ID: r.ID, UID: r.UID, Title: title, Sev: severity, Annotations: annotations}
}

// firing is the payload the dispatcher would send for r's series (legacy route).
func firing(r rule, series map[string]string, start time.Time) notify.Notification {
	return dispatch.PreviewNotification(dispatch.PreviewAlert{RuleID: r.ID, RuleUID: r.UID, Title: r.Title, Severity: r.Sev,
		Annotations: r.Annotations, Series: series, Labels: series, Start: start}, nil, "https://dash.example.test")
}

// freeze enqueues n for the contact point's integration uid and runs the worker until its body is
// frozen (its send may fail: only the body and the log row matter here). It returns the job.
func (e *env) freeze(t *testing.T, cp uuid.UUID, cpUID, uid string, n notify.Notification) uuid.UUID {
	t.Helper()
	var integs []struct{ UID, Kind string }
	if err := json.Unmarshal([]byte(storetest.QueryString(t, e.tdb.SuperURL, "SELECT integrations::text FROM contact_points WHERE id = $1", cp)), &integs); err != nil {
		t.Fatal(err)
	}
	idx := slices.IndexFunc(integs, func(i struct{ UID, Kind string }) bool { return i.UID == uid })
	if idx < 0 {
		t.Fatalf("no integration %s on %s", uid, cpUID)
	}
	payload, _ := json.Marshal(n)
	id := uuid.New()
	var key [32]byte
	_, _ = rand.Read(key[:])
	err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
		_, err := tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{{ID: id, IdemKey: key, ContactPointID: cp, IntegrationUID: uid,
			IntegrationIdx: int16(idx), IntegrationKind: integs[idx].Kind, Kind: "notification", MaxAttempts: 1, TimeoutMs: 2000, //nolint:gosec // a few integrations
			Lifetime: time.Hour, Fencing: 1, Payload: payload}})
		return err
	})
	if err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	e.startWorker(t)
	e.waitFrozen(t, id)
	return id
}

// waitFrozen waits for the job's body and log row.
func (e *env) waitFrozen(t *testing.T, id uuid.UUID) {
	t.Helper()
	end := time.Now().Add(2 * time.Minute)
	for storetest.QueryInt(t, e.tdb.SuperURL, `SELECT count(*) FROM delivery_jobs j JOIN notification_job_log l ON l.job_id = j.id
		WHERE j.id = $1 AND j.body IS NOT NULL`, id) != 1 {
		if time.Now().After(end) {
			t.Fatalf("job %s was not frozen: %v", id, storetest.QueryRows(t, e.tdb.SuperURL,
				"SELECT status, coalesce(last_error, '') FROM delivery_jobs WHERE id = $1", id))
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// storedHash is the job's body_hash (hex) and body.
func (e *env) storedHash(t *testing.T, id uuid.UUID) (string, []byte) {
	t.Helper()
	r := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT encode(body_hash, 'hex'), encode(body, 'hex') FROM delivery_jobs WHERE id = $1", id)
	b, _ := hexDecode(r[0][1])
	return r[0][0], b
}

func hexDecode(s string) ([]byte, error) {
	out := make([]byte, len(s)/2)
	for i := range out {
		v, err := strconv.ParseUint(s[2*i:2*i+2], 16, 8)
		if err != nil {
			return nil, err
		}
		out[i] = byte(v)
	}
	return out, nil
}

// The response's JSON (AlertNotificationPreview).
type (
	pvError struct {
		Template, Code string
		Line, Col      *int
		Message        *string
	}
	pvStored struct {
		Size    int64
		Sha256  string
		Matches bool
	}
	pvPayload struct {
		Kind string
		Raw  string
		View json.RawMessage
	}
	pvIntegration struct {
		UID, Kind, Status string
		Reason            *string
		Sent              bool
		Withheld          int
		Members           *int
		Fallback          *string
		Stored            *pvStored
		Errors            []pvError
		Kept, Truncated   int
		Size              *int
		Sha256            *string
		Payload           *pvPayload
	}
	pvTarget struct {
		RouteID      *string
		RoutePath    []string
		ContactPoint *struct{ UID, Name string }
		Integrations []pvIntegration
	}
	pvResponse struct {
		RenderedAt         int64
		Identity           string
		Notify             bool
		Source, Status     string
		Alerts             int
		PolicyVersion      *int64
		GroupIDPlaceholder bool `json:"groupIdPlaceholder"`
		Truncated          bool
		Targets            []pvTarget
	}
	pvErrorBody struct {
		Error struct {
			Code   string
			Fields []struct {
				Pointer    string
				MessageKey string `json:"message_key"`
			}
			Hint map[string]any
		}
	}
)

// answer is a preview's HTTP answer.
type answer struct {
	status int
	raw    []byte
	body   pvResponse
	err    pvErrorBody
}

// field is the first field's pointer and key of an error answer.
func (a answer) field() string {
	if len(a.err.Error.Fields) == 0 {
		return ""
	}
	return a.err.Error.Fields[0].Pointer + " " + a.err.Error.Fields[0].MessageKey
}

// reason is the error's hint.reason.
func (a answer) reason() string {
	s, _ := a.err.Error.Hint["reason"].(string)
	return s
}

// post sends a preview request.
func (e *env) post(t *testing.T, req any) answer {
	t.Helper()
	b, _ := json.Marshal(req)
	res, err := e.srv.Client().Post(e.srv.URL+"/api/dash/v1/alerting/preview", "application/json", bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	raw, _ := io.ReadAll(res.Body)
	a := answer{status: res.StatusCode, raw: raw}
	if res.StatusCode == http.StatusOK {
		if err := json.Unmarshal(raw, &a.body); err != nil {
			t.Fatalf("answer: %v", err)
		}
		if res.Header.Get("Cache-Control") != "no-store" {
			t.Error("the preview is cacheable")
		}
	} else {
		_ = json.Unmarshal(raw, &a.err)
	}
	return a
}

// ok fails unless the answer is 200.
func (a answer) ok(t *testing.T) pvResponse {
	t.Helper()
	if a.status != http.StatusOK {
		t.Fatalf("status %d: %s", a.status, a.raw)
	}
	return a.body
}

// integration is the entry (cp, uid) of an answer.
func (r pvResponse) integration(t *testing.T, cp, uid string) pvIntegration {
	t.Helper()
	for _, tg := range r.Targets {
		if tg.ContactPoint == nil || tg.ContactPoint.UID != cp {
			continue
		}
		for _, i := range tg.Integrations {
			if i.UID == uid {
				return i
			}
		}
	}
	t.Fatalf("no integration (%s, %s) in %+v", cp, uid, r)
	return pvIntegration{}
}

// savedJob is a past job request of rule uid.
func savedJob(uid string, job uuid.UUID) map[string]any {
	return map[string]any{"rule": map[string]any{"uid": uid}, "firing": map[string]any{"job": job.String()}}
}

// savedBacktest is a backtest request of rule uid over series labels.
func savedBacktest(uid string, labels map[string]string) map[string]any {
	return map[string]any{"rule": map[string]any{"uid": uid}, "firing": map[string]any{"backtest": map[string]any{"labels": labels,
		"startMs": clock.Add(-10 * time.Minute).UnixMilli()}}}
}

// sha is the hex SHA-256 of b.
func sha(b []byte) string {
	h := sha256.Sum256(b)
	return fmt.Sprintf("%x", h)
}

// fixture is F (§5): contact point P with w1, s1, e1 and p1 and the text override calling footer
// (v1 "— v1"), the routed policy v1 team=payments → P, rule R "checkout 5xx" SEV2.
type fixture struct {
	P  uuid.UUID
	R  rule
	ev *env
}

func newF(t *testing.T, e *env) fixture {
	t.Helper()
	e.putTemplate(t, "footer", footer("— v1"))
	p := e.contactPoint(t, "p", `{{template "footer" .}}`, nil, e.webhookI("w1"), e.slackI("s1"), emailI("e1"), e.pushI(t, "p1"))
	e.route(t, 0, teamTree([3]string{"team", "payments", "p"}))
	r := e.rule(t, "checkout 5xx", "payments", "SEV2", map[string]string{"team": "payments"}, map[string]string{"summary": "5xx above 1%"})
	return fixture{P: p, R: r, ev: e}
}

// job freezes R's firing of instance on P's integration uid.
func (f fixture) job(t *testing.T, uid, instance string) uuid.UUID {
	t.Helper()
	n := firing(f.R, map[string]string{"team": "payments", "instance": instance}, clock.Add(-5*time.Minute))
	return f.ev.freeze(t, f.P, "p", uid, n)
}

// digestF is D (§5): F with w1 alone on P, limit {count 1, interval 1 h}, footer 60 KiB of x. R
// fired a; b–f are members 1–5 of one digest job on w1: four compose ≈ 240 KiB, five ≈ 300 KiB,
// so the worker packs four and freezes b–e.
type digestF struct {
	fixture
	job     uuid.UUID
	members []notify.Notification
}

// newD builds D; mutate, when set, changes the members before the job is enqueued.
func newD(t *testing.T, e *env, mutate func(r rule, ms []notify.Notification)) digestF {
	t.Helper()
	e.putTemplate(t, "footer", footer(strings.Repeat("x", 60<<10)))
	p := e.contactPoint(t, "p", `{{template "footer" .}}`, map[string]any{"rateLimit": map[string]any{"count": 1, "intervalSeconds": 3600}},
		e.webhookI("w1"))
	e.route(t, 0, teamTree([3]string{"team", "payments", "p"}))
	r := e.rule(t, "checkout 5xx", "payments", "SEV2", map[string]string{"team": "payments"}, nil)
	f := fixture{P: p, R: r, ev: e}
	var ms []notify.Notification
	for i, x := range []string{"b", "c", "d", "e", "f"} {
		ms = append(ms, firing(r, map[string]string{"team": "payments", "instance": x}, clock.Add(time.Duration(i-10)*time.Minute)))
	}
	if mutate != nil {
		mutate(r, ms)
	}
	return digestF{fixture: f, job: e.digestJob(t, p, "w1", ms), members: ms}
}

// digestJob writes a sending digest of members on the integration uid and its job, as the
// dispatcher's flush does, and runs the worker until the job is frozen.
func (e *env) digestJob(t *testing.T, cp uuid.UUID, uid string, members []notify.Notification) uuid.UUID {
	t.Helper()
	id, job := uuid.New(), uuid.New()
	d := &model.Digest{Cause: "rate_limit", From: clock.Add(-10 * time.Minute), To: clock.Add(-time.Minute)}
	for i, m := range members {
		k := sha256.Sum256([]byte(id.String() + strconv.Itoa(i)))
		d.Members = append(d.Members, m)
		d.Keys = append(d.Keys, fmt.Sprintf("%x", k))
	}
	rules := []uuid.UUID{}
	for _, m := range members {
		if m.PauseCheckRules != nil {
			rules = append(rules, (*m.PauseCheckRules)...)
		}
	}
	top := notify.Notification{V: 1, GroupKey: model.DigestGroupKeyPrefix + cp.String() + "|" + uid, Status: "firing", RouteID: "digest",
		Reason: "digest", RoutePath: []string{"digest"}, GroupLabels: map[string]string{}, PauseCheckRules: &rules, Alerts: []notify.Alert{}, Digest: d}
	payload, _ := json.Marshal(top)
	err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.CreateDigest(ctx, store.Digest{ID: id, JobID: job, ContactPointID: cp, IntegrationUID: uid, IntegrationKind: "webhook",
			Cause: "rate_limit", State: "open", OpenedAt: time.Now(), DueAt: time.Now()}, 1); err != nil {
			return err
		}
		for i, m := range d.Members {
			b, _ := json.Marshal(m)
			k := sha256.Sum256([]byte(id.String() + strconv.Itoa(i)))
			if _, err := tx.AddDigestMember(ctx, id, k[:], b, time.Now()); err != nil {
				return err
			}
		}
		if err := tx.MarkDigestSending(ctx, id, 1); err != nil {
			return err
		}
		_, err := tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{{ID: job, IdemKey: sha256.Sum256(job[:]), ContactPointID: cp, IntegrationUID: uid,
			IntegrationKind: "webhook", Kind: "notification", MaxAttempts: 1, TimeoutMs: 2000, Lifetime: time.Hour, Fencing: 1, Payload: payload,
			DigestDue: true}})
		return err
	})
	if err != nil {
		t.Fatalf("digest job: %v", err)
	}
	e.startWorker(t)
	e.waitFrozen(t, job)
	return job
}
