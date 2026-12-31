//go:build itest

package silenceapi_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silenceapi"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The itests of the silence API (ADR-0098, ALR-077, ALR-078): the whole gateway over the real services, as the application's role, on
// PostgreSQL 15 and 16. Alerts are rows of alert_instances, as the evaluator writes them.

const (
	route   = "/api/dash/v1/alerting/silences"
	hour    = int64(3600_000)
	forHour = `{"minutes":60}`
)

type env struct {
	t      *testing.T
	tdb    *storetest.TestDB
	db     *store.Db
	org    core.OrgID
	boards *boards.Service
	rules  *rules.Service
	pol    redact.Loader
	ring   *secrets.Keyring
	h      http.Handler
	who    core.Principal
	actor  core.Actor
	ids    map[string]uuid.UUID // the rules' ids by uid
}

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

func keyring(t *testing.T) *secrets.Keyring {
	t.Helper()
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	kek, cfgPath := filepath.Join(dir, "kek"), filepath.Join(dir, "pulsus-dash.yaml")
	for p, b := range map[string]string{kek: base64.StdEncoding.EncodeToString(key), cfgPath: "kek:\n  provider: file\n  key_ref: file:" + kek + "\n"} {
		if err := os.WriteFile(p, []byte(b), 0o400); err != nil {
			t.Fatal(err)
		}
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

func newEnv(t *testing.T, c storetest.Cluster) *env {
	t.Helper()
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation", Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	db, err := store.Open(itestCtx(t), tdb.AppURL, 8)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	st, err := db.InstallState(itestCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	pol, err := redact.NewLoader(redact.LoaderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	e := &env{t: t, tdb: tdb, db: db, org: st.BootstrapOrg, boards: boards.New(db, nil), rules: rules.New(db, nil), pol: pol, ring: keyring(t), ids: map[string]uuid.UUID{},
		who: core.LocalPrincipal, actor: core.LocalActor()}
	e.h = e.gateway(nil, secrets.New(db, e.ring, slog.New(slog.DiscardHandler)))
	return e
}

// gateway is the gateway with the authoriser a (nil: the built-in roles) and the secret store.
func (e *env) gateway(a core.Authorizer, sec *secrets.Store) http.Handler {
	log := slog.New(slog.DiscardHandler)
	hist := history.New(e.db, e.pol, sec)
	return gateway.New(gateway.Deps{Logger: log, AlertRules: e.rules, Boards: e.boards, Folders: e.boards, AlertHistory: hist, Authz: a, Org: e.org,
		Policies: policy.NewService(policy.Options{DB: e.db}), Silences: silenceapi.New(silenceapi.Options{DB: e.db, History: hist, Authz: a, Logger: log}),
		Identify: func(*http.Request) (core.Principal, core.Actor) { return e.who, e.actor }})
}

// clusters runs fn on each version of PostgreSQL.
func clusters(t *testing.T, fn func(t *testing.T, e *env)) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			fn(t, newEnv(t, c))
		})
	}
}

// as makes the requests from now on come from a user of the role.
func (e *env) as(name, role string) uuid.UUID {
	e.t.Helper()
	id := uuid.New()
	storetest.Exec(e.t, e.tdb.SuperURL, "INSERT INTO users (org_id, id, email, display_name, role) VALUES ($1, $2, $3, $4, $5)", uuid.UUID(e.org), id,
		id.String()+"@example.org", name, role)
	e.who, e.actor = core.Principal{ID: id.String(), Name: name, Role: role}, core.Actor{Kind: core.ActorUser, ID: id, Name: name}
	return id
}

func (e *env) rc() *core.RequestCtx {
	return &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
}

// rule makes a rule with the uid, whose title is the uid too.
func (e *env) rule(uid string, mod func(*rulespec.Rule)) {
	e.t.Helper()
	op, v, ref := "above", 1.5, "A"
	s := rulespec.Rule{Title: uid, OwnerTeam: "shop", Kind: "threshold", Queries: []rulespec.Query{{Ref: "A", Lang: "promql", Text: "up"}},
		Condition: rulespec.Condition{Type: "threshold", Ref: &ref, Op: &op, Value: &v}, Interval: "1m", For: "5m", Severity: "SEV2"}
	if mod != nil {
		mod(&s)
	}
	b, err := json.Marshal(s)
	if err != nil {
		e.t.Fatal(err)
	}
	r, err := e.rules.CreateRule(itestCtx(e.t), e.rc(), b)
	if err != nil {
		e.t.Fatalf("rule %s: %v", uid, err)
	}
	storetest.Exec(e.t, e.tdb.SuperURL, "UPDATE alert_rules SET uid = $2 WHERE id = $1", r.ID, uid)
	e.ids[uid] = r.ID
}

// labelled gives a rule labels: name, value, and so on.
func labelled(kv ...string) func(*rulespec.Rule) {
	return func(r *rulespec.Rule) { r.Labels = labels(kv...) }
}

func labels(kv ...string) map[string]string {
	out := map[string]string{}
	for i := 0; i+1 < len(kv); i += 2 {
		out[kv[i]] = kv[i+1]
	}
	return out
}

// alert puts the rule's instance n into the state with the labels.
func (e *env) alert(rule string, n int64, state string, kv ...string) {
	e.t.Helper()
	b, _ := json.Marshal(labels(kv...))
	storetest.Exec(e.t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
		active_at, fired_at, last_eval_at, flags, fencing, eval_state, history_since)
		VALUES ($1, $2, int8send($3::bigint), $4::jsonb, $4::jsonb, $5, now() - interval '10 minutes', now() - interval '15 minutes', now() - interval '10 minutes', now(), 0, 1, '{}'::jsonb,
		  now() - interval '1 hour')
		ON CONFLICT (org_id, rule_id, labels_hash) DO UPDATE SET state = EXCLUDED.state, labels = EXCLUDED.labels`, uuid.UUID(e.org), e.ids[rule], n, string(b), state)
}

// instances are the ids that the API gives the rule's alerts, by the value of the label.
func (e *env) instances(rule, label string) map[string]string {
	e.t.Helper()
	out := map[string]string{}
	for _, i := range e.do("GET", "/api/dash/v1/alerting/instances?rule="+rule, "", 200).list("items") {
		out[i.obj("labels").str(label)] = i.str("instance")
	}
	return out
}

// obj is a JSON object of an answer.
type obj map[string]any

func (o obj) obj(k string) obj    { m, _ := o[k].(map[string]any); return m }
func (o obj) str(k string) string { s, _ := o[k].(string); return s }
func (o obj) num(k string) int64  { f, _ := o[k].(float64); return int64(f) }
func (o obj) has(k string) bool   { _, ok := o[k]; return ok }
func (o obj) list(k string) []obj {
	var out []obj
	l, _ := o[k].([]any)
	for _, x := range l {
		m, _ := x.(map[string]any)
		out = append(out, m)
	}
	return out
}

// strs are the strings of a list, joined.
func (o obj) strs(k string) string {
	var out []string
	l, _ := o[k].([]any)
	for _, x := range l {
		out = append(out, fmt.Sprint(x))
	}
	return strings.Join(out, " ")
}

// reason is why a request was refused: the hint's reason, or the first field's key and its pointer.
func (o obj) reason() string {
	err := o.obj("error")
	if r := err.obj("hint").str("reason"); r != "" {
		return r
	}
	if f := err.list("fields"); len(f) > 0 {
		return strings.TrimSpace(f[0].str("message_key") + " " + f[0].str("pointer"))
	}
	return err.str("code")
}

func (e *env) send(h http.Handler, method, path, body string, kv ...string) (int, http.Header, obj) {
	e.t.Helper()
	req := httptest.NewRequest(method, path, bytes.NewReader([]byte(body)))
	for i := 0; i+1 < len(kv); i += 2 {
		req.Header.Set(kv[i], kv[i+1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	var out obj
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		e.t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body)
	}
	conforms(e.t, method, path, body, w.Code, w.Body.Bytes())
	return w.Code, w.Header(), out
}

// do sends the request and wants the status.
func (e *env) do(method, path, body string, status int, kv ...string) obj {
	e.t.Helper()
	got, _, out := e.send(e.h, method, path, body, kv...)
	if got != status {
		b, _ := json.Marshal(out)
		e.t.Fatalf("%s %s %s: %d %s, want %d", method, path, body, got, b, status)
	}
	return out
}

// refused sends the request and wants the status and the reason.
func (e *env) refused(method, path, body string, status int, reason string, kv ...string) obj {
	e.t.Helper()
	got, _, out := e.send(e.h, method, path, body, kv...)
	if got != status || out.reason() != reason {
		b, _ := json.Marshal(out)
		e.t.Errorf("%s %s %s: %d %s, want %d %s", method, path, body, got, b, status, reason)
	}
	return out
}

// silence is a body: the scope, the schedule and more members.
func silence(scope, schedule string, more ...string) string {
	return `{"scope":` + scope + `,"schedule":` + schedule + `,"reason":"disk swap"` + strings.Join(append([]string{""}, more...), ",") + `}`
}

// add saves a silence with the uid and returns it.
func (e *env) add(uid, scope, schedule string, more ...string) obj {
	e.t.Helper()
	return e.do("POST", route, silence(scope, schedule, append(more, `"uid":"`+uid+`"`)...), 201).obj("silence")
}

func (e *env) get(uid string) obj { e.t.Helper(); return e.do("GET", route+"/"+uid, "", 200) }

func (e *env) put(uid, body string, status int) obj {
	e.t.Helper()
	return e.do("PUT", route+"/"+uid, body, status, "If-Match", `"`+e.get(uid).str("etag")+`"`)
}

// preview wants a preview of the scope.
func (e *env) preview(scope string) obj {
	e.t.Helper()
	return e.do("POST", route+"/preview", silence(scope, forHour), 200)
}

// covers is what a preview counts.
func covers(p obj) string {
	c := p.obj("covers")
	return fmt.Sprintf("%d alerts of %d rules: %d firing, %d pending, %d nodata, %d error", c.num("alerts"), c.num("rules"), c.num("firing"),
		c.num("pending"), c.num("nodata"), c.num("error"))
}

func (e *env) n(sql string, args ...any) int64 {
	return storetest.QueryInt(e.t, e.tdb.SuperURL, sql, args...)
}

// waking is whether the leader is asked to look at what the silence held back.
func (e *env) waking(uid string) bool {
	return e.n("SELECT count(*) FROM silences WHERE uid = $1 AND wake_pending", uid) == 1
}

func (e *env) slept() {
	storetest.Exec(e.t, e.tdb.SuperURL, "UPDATE silences SET wake_pending = false")
}

// muting are the uids of the silences that hold messages back now, as the dispatcher reads them.
func (e *env) muting() string {
	e.t.Helper()
	var out []string
	err := e.db.Tx(itestCtx(e.t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
		now, err := tx.LockSilencesShared(ctx)
		if err != nil {
			return err
		}
		rows, err := tx.ActiveSilences(ctx, now)
		for _, r := range rows {
			out = append(out, r.UID)
		}
		return err
	})
	if err != nil {
		e.t.Fatal(err)
	}
	return strings.Join(out, " ")
}

// shift moves all that the silence says about time by d.
func (e *env) shift(uid string, d time.Duration) {
	e.t.Helper()
	iv := strconv.FormatInt(d.Milliseconds(), 10) + " milliseconds"
	storetest.Exec(e.t, e.tdb.SuperURL, `UPDATE silence_windows w SET starts_at = starts_at + $2::interval, ends_at = ends_at + $2::interval, planned_end = planned_end + $2::interval
		FROM silences s WHERE s.id = w.silence_id AND s.uid = $1`, uid, iv)
	storetest.Exec(e.t, e.tdb.SuperURL, `UPDATE silences SET last_end = last_end + $2::interval, created_at = created_at + $2::interval,
		schedule = CASE WHEN schedule ? 'until' THEN schedule || jsonb_strip_nulls(jsonb_build_object('until', (schedule->>'until')::bigint + $3::bigint, 'from', (schedule->>'from')::bigint + $3::bigint)) ELSE schedule END
		WHERE uid = $1`, uid, iv, d.Milliseconds())
}

func query(kv ...string) string {
	q := url.Values{}
	for i := 0; i+1 < len(kv); i += 2 {
		q.Add(kv[i], kv[i+1])
	}
	return "?" + q.Encode()
}

// near is whether the moment ms is within 30 s of now + d.
func near(ms int64, d time.Duration) bool {
	off := time.UnixMilli(ms).Sub(time.Now().Add(d))
	return off < 30*time.Second && off > -30*time.Second
}
