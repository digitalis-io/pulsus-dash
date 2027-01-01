//go:build itest

package gateway_test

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
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/overlays"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz/authztest"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/pushlink"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-link-rbac (#530 §5, ALR-104, T16-036): the full gateway over the real rule, board,
// history and overlay services on PostgreSQL 15 and 16, with the fixture authoriser and fixture
// principals after 07 Table 4.4. Seed (as the local principal): board B "checkout overview" at
// version 42 with panel p, board D with panel q, and rule R (ownerTeam payments) linked to B/p and
// D/q, with one firing instance.

const (
	rbacRules = "/api/dash/v1/alerting/rules"
	rbacHash  = "sha256:7963f53dd069e91c26e85fa0a3de478e2ecf40df3ae2a58261078675437c796a"
)

type rbacEnv struct {
	tdb    *storetest.TestDB
	db     *store.Db
	org    core.OrgID
	rules  *rules.Service
	boards *boards.Service
	sec    *secrets.Store
	fx     *authztest.Fixture
	h      http.Handler // the fixture gateway
	b, d   string       // board uids
	r      string       // rule uid
	rID    uuid.UUID
}

func rbacCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

func (e *rbacEnv) localRC() *core.RequestCtx {
	return &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-rbac", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
}

// rbacSecrets is a secret store over db with a fresh file KEK (the instance ids' key).
func rbacSecrets(t *testing.T, db *store.Db) *secrets.Store {
	t.Helper()
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	kek := filepath.Join(dir, "kek")
	if err := os.WriteFile(kek, []byte(base64.StdEncoding.EncodeToString(key)), 0o400); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(dir, "pulsus-dash.yaml")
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
	return secrets.New(db, ring, slog.New(slog.DiscardHandler))
}

// rbacBoard creates a board with one panel and saves it until version n; it returns its uid.
func (e *rbacEnv) rbacBoard(t *testing.T, title, panel string, n int) string {
	t.Helper()
	spec := func(i int) []byte {
		b, _ := json.Marshal(map[string]any{"title": title, "sections": []any{},
			"panels": []any{map[string]any{"id": panel, "title": "Rate " + strconv.Itoa(i), "grid": map[string]int{"x": 0, "y": 0, "w": 6, "h": 8},
				"query": map[string]string{"lang": "promql", "text": "rate(x[5m])"}, "vis": map[string]string{"kind": "line"}}}})
		return b
	}
	b, err := e.boards.CreateBoard(rbacCtx(t), e.localRC(), spec(1))
	if err != nil {
		t.Fatal(err)
	}
	for i := 2; i <= n; i++ {
		if _, err := e.boards.SaveBoard(rbacCtx(t), e.localRC(), b.UID, int64(i-1), spec(i), ""); err != nil {
			t.Fatalf("save board %d: %v", i, err)
		}
	}
	return b.UID
}

type rbacLink struct {
	board, panel string
	refs         []string
}

// ruleSpec is a threshold rule of team over queries A and B with links.
func ruleSpec(t *testing.T, title, team string, links ...rbacLink) []byte {
	t.Helper()
	op, v, ref := "above", 1.5, "A"
	s := rulespec.Rule{Title: title, OwnerTeam: team, Kind: "threshold",
		Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: "rate(x[5m])"}, {Ref: "B", Lang: "promql", Text: "up"}},
		Condition: rulespec.Condition{Type: "threshold", Ref: &ref, Op: &op, Value: &v},
		Interval:  "1m", For: "5m", Severity: "SEV2"}
	for i, l := range links {
		refs := l.refs
		if refs == nil {
			refs = []string{"A"}
		}
		s.Links = append(s.Links, rulespec.Link{Board: l.board, Panel: l.panel, Refs: refs, Origin: i == 0,
			Source: rulespec.LinkSource{BoardVersion: 1, QueryHash: rbacHash}})
	}
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func newRBACEnv(t *testing.T, c storetest.Cluster) *rbacEnv {
	t.Helper()
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(rbacCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	db, err := store.Open(rbacCtx(t), tdb.AppURL, 8)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	st, err := db.InstallState(rbacCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	e := &rbacEnv{tdb: tdb, db: db, org: st.BootstrapOrg, boards: boards.New(db, nil), sec: rbacSecrets(t, db)}
	e.fx = &authztest.Fixture{By: map[string]authztest.Grants{}, Rules: func(context.Context) ([]core.RuleAuthzRef, error) {
		var out []core.RuleAuthzRef
		for _, row := range storetest.QueryRows(t, tdb.SuperURL, `SELECT r.id::text, r.uid, coalesce(v.spec->>'ownerTeam', ''), (r.deleted_at IS NOT NULL)::text
			FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version`) {
			out = append(out, core.RuleAuthzRef{ID: uuid.MustParse(row[0]), UID: row[1], OwnerTeam: row[2], Deleted: row[3] == "true"})
		}
		return out, nil
	}}
	e.rules = rules.NewWith(db, nil, rules.Options{Authz: e.fx})
	e.b = e.rbacBoard(t, "checkout overview", "p", 42)
	e.d = e.rbacBoard(t, "payments detail", "q", 1)
	// Seeded as the local principal, through a service with the local authoriser.
	r, err := rules.New(db, nil).CreateRule(rbacCtx(t), e.localRC(), ruleSpec(t, "Checkout p99", "payments", rbacLink{board: e.b, panel: "p"}, rbacLink{board: e.d, panel: "q"}))
	if err != nil {
		t.Fatalf("seed rule: %v", err)
	}
	e.r, e.rID = r.UID, r.ID
	storetest.Exec(t, tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
		active_at, fired_at, last_eval_at, flags, fencing, eval_state, history_since)
		SELECT org_id, id, int8send(1::bigint), '{"service":"checkout"}', '{"service":"checkout"}', 'firing', now() - interval '10 minutes',
		  now() - interval '15 minutes', now() - interval '10 minutes', now(), 0, 1, '{}'::jsonb, now() - interval '1 hour'
		FROM alert_rules WHERE id = $1`, e.rID)
	e.fx.By = map[string]authztest.Grants{
		"payments-editor":   {ReadRules: []uuid.UUID{e.rID}, ReadTeams: []string{"payments"}, WriteTeams: []string{"payments"}, ReadBoards: []string{e.b}},
		"payments-editor-2": {WriteTeams: []string{"payments"}, ReadBoards: []string{e.b}},
		"board-only":        {WriteBoards: []string{e.b}},
		"viewer":            {ReadBoards: []string{e.b}},
		"viewer-r":          {ReadRules: []uuid.UUID{e.rID}, ReadBoards: []string{e.b}},
		"board-editor":      {ReadRules: []uuid.UUID{e.rID}, WriteTeams: []string{"search"}, WriteBoards: []string{e.b}},
		"search-editor":     {ReadRules: []uuid.UUID{e.rID}, WriteTeams: []string{"search"}, ReadBoards: []string{e.b, e.d}},
		// Reads payments' rules by team only (review r1 #1: a move to another team hides them).
		"payments-viewer": {ReadTeams: []string{"payments"}, ReadBoards: []string{e.b}},
	}
	e.h = e.gateway(t, e.fx, authztest.Identify)
	return e
}

// gateway is the full gateway over the env's services with the authoriser a (nil: Roles) and
// identify (nil: the local principal).
func (e *rbacEnv) gateway(t *testing.T, a core.Authorizer, identify func(*http.Request) (core.Principal, core.Actor)) http.Handler {
	t.Helper()
	pol, err := redact.NewLoader(redact.LoaderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	svc := e.rules
	filter := authz.ReadFilter(authz.Roles{})
	if a != nil {
		filter = authz.ReadFilter(a)
	} else {
		svc = rules.NewWith(e.db, nil, rules.Options{})
	}
	return gateway.New(gateway.Deps{Logger: slog.New(slog.DiscardHandler), AlertRules: svc, Boards: e.boards, Folders: e.boards, BoardHistory: e.boards,
		AlertHistory: history.New(e.db, pol, e.sec), AlertOverlays: overlays.New(e.db, pol, filter), Authz: a, Identify: identify, Org: e.org})
}

type rbacResp struct {
	status int
	header http.Header
	raw    []byte
	body   map[string]any
}

// call sends one request as principal ("" sends no X-Test-Principal) with the headers kv.
func call(t *testing.T, h http.Handler, principal, method, path string, body []byte, kv ...string) rbacResp {
	t.Helper()
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	if principal != "" {
		req.Header.Set(authztest.PrincipalHeader, principal)
	}
	for i := 0; i+1 < len(kv); i += 2 {
		req.Header.Set(kv[i], kv[i+1])
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	out := rbacResp{status: rec.Code, header: rec.Header(), raw: rec.Body.Bytes()}
	if len(out.raw) > 0 {
		_ = json.Unmarshal(out.raw, &out.body)
	}
	return out
}

func wrap(spec []byte) []byte { return append(append([]byte(`{"spec":`), spec...), '}') }

// errOf is the error envelope's code, hint and fields ("pointer key").
func errOf(r rbacResp) (string, map[string]any, []string) {
	e, _ := r.body["error"].(map[string]any)
	code, _ := e["code"].(string)
	hint, _ := e["hint"].(map[string]any)
	var fields []string
	fs, _ := e["fields"].([]any)
	for _, f := range fs {
		m, _ := f.(map[string]any)
		fields = append(fields, fmt.Sprint(m["pointer"])+" "+fmt.Sprint(m["message_key"]))
	}
	return code, hint, fields
}

// state is everything a refused write must leave as it was: R's head row, every version, link and
// audit row of the database.
func (e *rbacEnv) state(t *testing.T) string {
	t.Helper()
	q := func(sql string, args ...any) string {
		return fmt.Sprint(storetest.QueryRows(t, e.tdb.SuperURL, sql, args...))
	}
	return q(`SELECT head_version::text, etag::text, paused::text, (deleted_at IS NULL)::text, coalesce(managed_by, '') FROM alert_rules WHERE id = $1`, e.rID) +
		q(`SELECT count(*)::text FROM alert_rules`) + q(`SELECT rule_id::text, version::text FROM alert_rule_versions ORDER BY 1, 2`) +
		q(`SELECT rule_id::text, board_uid, panel_id FROM alert_rule_links ORDER BY 1, 2, 3`) + q(`SELECT count(*)::text FROM audit_events`)
}

func (e *rbacEnv) etag(t *testing.T) string {
	t.Helper()
	return `"` + storetest.QueryString(t, e.tdb.SuperURL, "SELECT etag::text FROM alert_rules WHERE id = $1", e.rID) + `"`
}

func (e *rbacEnv) links(t *testing.T) []string {
	t.Helper()
	var out []string
	for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT board_uid || '/' || panel_id FROM alert_rule_links WHERE rule_id = $1 ORDER BY 1", e.rID) {
		out = append(out, r[0])
	}
	return out
}

func (e *rbacEnv) linkPath(board, panel string) string {
	return rbacRules + "/" + e.r + "/links/" + board + "/" + panel
}

func window() string {
	now := time.Now()
	return "?from=" + strconv.FormatInt(now.Add(-time.Hour).UnixMilli(), 10) + "&to=" + strconv.FormatInt(now.UnixMilli(), 10)
}

func uidsOf(r rbacResp, key string) []string {
	xs, _ := r.body[key].([]any)
	var out []string
	for _, x := range xs {
		m, _ := x.(map[string]any)
		if s, ok := m["uid"].(string); ok {
			out = append(out, s)
		} else if s, ok := m["rule"].(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func rbacClusters(t *testing.T, f func(t *testing.T, e *rbacEnv)) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) { f(t, newRBACEnv(t, c)) })
	}
}

// TestRBACChartBoundCreateBoardReadOnly (ALR-104 AC1): a payments editor who reads board B links a
// new payments rule to it, authored as them; the board's head, ETag and spec are unchanged.
func TestRBACChartBoundCreateBoardReadOnly(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		boardRow := func() string {
			return fmt.Sprint(storetest.QueryRows(t, e.tdb.SuperURL, `SELECT b.head_version, b.etag, v.spec::text FROM boards b
				JOIN board_versions v ON v.board_id = b.id AND v.version = b.head_version WHERE b.uid = $1`, e.b))
		}
		before := boardRow()
		r := call(t, e.h, "payments-editor", http.MethodPost, rbacRules, wrap(ruleSpec(t, "Checkout errors", "payments", rbacLink{board: e.b, panel: "p"})))
		if r.status != http.StatusCreated {
			t.Fatalf("create: %d %s", r.status, r.raw)
		}
		uid, _ := r.body["uid"].(string)
		want := map[string]any{"kind": "user", "name": "Payments Editor", "id": authztest.ActorID("payments-editor").String()}
		if !reflect.DeepEqual(r.body["updatedBy"], want) {
			t.Errorf("updatedBy %v, want %v", r.body["updatedBy"], want)
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, `SELECT count(*) FROM alert_rule_links l JOIN alert_rules r ON r.id = l.rule_id
			WHERE r.uid = $1 AND l.board_uid = $2 AND l.panel_id = 'p'`, uid, e.b); n != 1 {
			t.Errorf("link rows %d, want 1", n)
		}
		if after := boardRow(); after != before || !bytes.HasPrefix([]byte(after), []byte("[[42 42 ")) {
			t.Errorf("board B before %.40s… after %.40s…, want version 42 unchanged", before, after)
		}
	})
}

// TestRBACCreateLinkUnreadableBoard (07 Table 4.4 row 4 deny): a link to a board the caller cannot
// read is refused at its pointer, with nothing written or notified.
func TestRBACCreateLinkUnreadableBoard(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		before := e.state(t)
		l := storetest.Listen(t, e.tdb.SuperURL, "dash_alerting_rules")
		r := call(t, e.h, "payments-editor", http.MethodPost, rbacRules, wrap(ruleSpec(t, "Payments", "payments", rbacLink{board: e.d, panel: "q"})))
		code, hint, fields := errOf(r)
		if r.status != http.StatusForbidden || code != "forbidden" || !slices.Equal(fields, []string{"/spec/links/0/board rule.links.board.forbidden"}) ||
			!reflect.DeepEqual(hint, map[string]any{"reason": "board.read", "request_access": map[string]any{"board": e.d}}) {
			t.Fatalf("create: %d %s", r.status, r.raw)
		}
		if after := e.state(t); after != before {
			t.Errorf("state changed:\n%s\n%s", before, after)
		}
		if n := l.Next(t, 300*time.Millisecond); n != "" {
			t.Errorf("NOTIFY %q", n)
		}
	})
}

// TestRBACCreateOtherTeam (row 3 deny): a rule of a team the caller cannot write is refused, and so
// is the same request replayed with its Idempotency-Key.
func TestRBACCreateOtherTeam(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		before := e.state(t)
		body := wrap(ruleSpec(t, "Search", "search"))
		for i := range 2 {
			r := call(t, e.h, "payments-editor", http.MethodPost, rbacRules, body, "Idempotency-Key", "k-other-team")
			code, hint, fields := errOf(r)
			if r.status != http.StatusForbidden || code != "forbidden" || fields != nil ||
				!reflect.DeepEqual(hint, map[string]any{"reason": "alert.rule.write", "request_access": map[string]any{"owner_team": "search"}}) {
				t.Fatalf("create %d: %d %s", i, r.status, r.raw)
			}
		}
		if after := e.state(t); after != before {
			t.Errorf("state changed:\n%s\n%s", before, after)
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM alert_rule_idempotency"); n != 0 {
			t.Errorf("%d idempotency keys, want 0", n)
		}
	})
}

// TestRBACReplayUnreadableRule (ALR-104 no reveal, #629, #527 §3.1): a keyed create replays only
// to a caller who can read the stored rule; anyone else gets 403 idempotency_replay_forbidden
// without the rule, live or deleted.
func TestRBACReplayUnreadableRule(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		body := wrap(ruleSpec(t, "Keyed", "payments", rbacLink{board: e.b, panel: "p"}))
		first := call(t, e.h, "payments-editor", http.MethodPost, rbacRules, body, "Idempotency-Key", "k-1")
		if first.status != http.StatusCreated {
			t.Fatalf("create: %d %s", first.status, first.raw)
		}
		uid, _ := first.body["uid"].(string)
		refused := func(when string) {
			t.Helper()
			before := e.state(t)
			r := call(t, e.h, "payments-editor-2", http.MethodPost, rbacRules, body, "Idempotency-Key", "k-1")
			code, hint, _ := errOf(r)
			if r.status != http.StatusForbidden || code != "forbidden" || hint["reason"] != "idempotency_replay_forbidden" ||
				r.header.Get("ETag") != "" || r.header.Get("Location") != "" || bytes.Contains(r.raw, []byte(uid)) || r.body["spec"] != nil {
				t.Errorf("%s: %d ETag %q Location %q %s", when, r.status, r.header.Get("ETag"), r.header.Get("Location"), r.raw)
			}
			if after := e.state(t); after != before {
				t.Errorf("%s: state changed", when)
			}
		}
		refused("live")
		del := call(t, e.h, "payments-editor", http.MethodDelete, rbacRules+"/"+uid, nil, "If-Match", first.header.Get("ETag"))
		if del.status != http.StatusNoContent {
			t.Fatalf("delete: %d %s", del.status, del.raw)
		}
		refused("deleted")
		r := call(t, e.h, "payments-editor", http.MethodPost, rbacRules, body, "Idempotency-Key", "k-1")
		if r.status != http.StatusCreated || r.header.Get("Idempotent-Replayed") != "true" || !bytes.Equal(r.raw, first.raw) ||
			r.header.Get("ETag") != first.header.Get("ETag") {
			t.Errorf("reader replay: %d replayed %q %s", r.status, r.header.Get("Idempotent-Replayed"), r.raw)
		}
	})
}

// TestBatchCreateBoardForbidden (T16-036, #527 §3.1): a batch whose spec 1 links a board the caller
// cannot read is refused at that spec's link pointer, with nothing written.
func TestBatchCreateBoardForbidden(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		before := e.state(t)
		body := []byte(`{"rules":[{"spec":` + string(ruleSpec(t, "Batch one", "payments", rbacLink{board: e.b, panel: "p"})) +
			`},{"spec":` + string(ruleSpec(t, "Batch two", "payments", rbacLink{board: e.d, panel: "q"})) + `}]}`)
		r := call(t, e.h, "payments-editor", http.MethodPost, rbacRules+"/batch", body, "Idempotency-Key", "k-batch-b2")
		code, hint, fields := errOf(r)
		if r.status != http.StatusForbidden || code != "forbidden" || !slices.Equal(fields, []string{"/rules/1/spec/links/0/board rule.links.board.forbidden"}) ||
			!reflect.DeepEqual(hint, map[string]any{"reason": "board.read", "request_access": map[string]any{"board": e.d}}) {
			t.Fatalf("batch: %d %s", r.status, r.raw)
		}
		if after := e.state(t); after != before {
			t.Errorf("state changed:\n%s\n%s", before, after)
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM alert_rule_batch_idempotency"); n != 0 {
			t.Errorf("%d batch keys, want 0", n)
		}
	})
}

// TestRBACViewerCannotReadRule (ALR-104 AC2, T16-035): a board viewer without rule read sees no
// trace of R: not on the board's overlays, the list, its facets or the instance list; every read
// of R is the unknown rule's 404.
func TestRBACViewerCannotReadRule(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		r := call(t, e.h, "viewer", http.MethodGet, "/api/dash/v1/alerting/boards/"+e.b+"/overlays"+window(), nil)
		if rs, ok := r.body["rules"].([]any); r.status != http.StatusOK || !ok || len(rs) != 0 {
			t.Errorf("overlays: %d %s, want rules []", r.status, r.raw)
		}
		r = call(t, e.h, "viewer", http.MethodGet, rbacRules, nil)
		if r.status != http.StatusOK || len(uidsOf(r, "items")) != 0 || !reflect.DeepEqual(r.body["facets"], map[string]any{"linked": 0.0, "standalone": 0.0, "unlinked": 0.0, "drifted": 0.0}) {
			t.Errorf("list: %d %s", r.status, r.raw)
		}
		unknown := call(t, e.h, "viewer", http.MethodGet, rbacRules+"/nope", nil)
		for _, p := range []string{"", "/versions", "/versions/1", "/history", "/notifications", "/instances/aaaaaaaaaaaaaaaaaaaaaa"} {
			r := call(t, e.h, "viewer", http.MethodGet, rbacRules+"/"+e.r+p, nil)
			if r.status != http.StatusNotFound || bytes.Contains(r.raw, []byte(e.r)) {
				t.Errorf("GET …%s: %d %s, want 404", p, r.status, r.raw)
			}
			if p == "" && !bytes.Equal(r.raw, unknown.raw) {
				t.Errorf("GET: %s, want the unknown rule's %s", r.raw, unknown.raw)
			}
		}
		r = call(t, e.h, "viewer", http.MethodGet, "/api/dash/v1/alerting/instances", nil)
		if r.status != http.StatusOK || len(uidsOf(r, "items")) != 0 {
			t.Errorf("instances: %d %s, want none", r.status, r.raw)
		}
	})
}

// TestRBACViewerWithReadSeesRule (row 1 allow): with rule read the viewer sees R once on the
// overlays and in the list.
func TestRBACViewerWithReadSeesRule(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		r := call(t, e.h, "viewer-r", http.MethodGet, "/api/dash/v1/alerting/boards/"+e.b+"/overlays"+window(), nil)
		if got := uidsOf(r, "rules"); r.status != http.StatusOK || !slices.Equal(got, []string{e.r}) {
			t.Errorf("overlays: %d %v", r.status, got)
		}
		r = call(t, e.h, "viewer-r", http.MethodGet, rbacRules, nil)
		if got := uidsOf(r, "items"); r.status != http.StatusOK || !slices.Equal(got, []string{e.r}) ||
			!reflect.DeepEqual(r.body["facets"], map[string]any{"linked": 1.0, "standalone": 0.0, "unlinked": 0.0, "drifted": 1.0}) {
			t.Errorf("list: %d %s", r.status, r.raw)
		}
		r = call(t, e.h, "viewer-r", http.MethodGet, "/api/dash/v1/alerting/instances", nil)
		if got := uidsOf(r, "items"); r.status != http.StatusOK || !slices.Equal(got, []string{e.r}) {
			t.Errorf("instances: %d %s", r.status, r.raw)
		}
	})
}

// TestRBACOverlaysUnreadableBoard (row 1 deny): a board the caller cannot read is 404.
func TestRBACOverlaysUnreadableBoard(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		r := call(t, e.h, "board-editor", http.MethodGet, "/api/dash/v1/alerting/boards/"+e.d+"/overlays"+window(), nil)
		unknown := call(t, e.h, "board-editor", http.MethodGet, "/api/dash/v1/alerting/boards/nope/overlays"+window(), nil)
		if r.status != http.StatusNotFound || !bytes.Equal(r.raw, unknown.raw) {
			t.Errorf("overlays of D: %d %s, want the unknown board's %d %s", r.status, r.raw, unknown.status, unknown.raw)
		}
	})
}

// TestRBACBoardEditorDetach (ALR-104 AC3, T16-033): an editor of B who reads R but cannot write
// its team detaches R from B by board write; the new version is authored as them, R keeps
// running and its alert keeps its activity.
func TestRBACBoardEditorDetach(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		activeAt := storetest.QueryString(t, e.tdb.SuperURL, "SELECT active_at::text FROM alert_instances WHERE rule_id = $1", e.rID)
		r := call(t, e.h, "board-editor", http.MethodDelete, e.linkPath(e.b, "p"), nil, "If-Match", e.etag(t))
		rule, _ := r.body["rule"].(map[string]any)
		if r.status != http.StatusOK || rule["version"] != 2.0 || r.header.Get("ETag") == "" || r.body["changed"] != true {
			t.Fatalf("detach: %d %s", r.status, r.raw)
		}
		if got := e.links(t); !slices.Equal(got, []string{e.d + "/q"}) {
			t.Errorf("links %v, want [D/q]", got)
		}
		v := call(t, e.h, "board-editor", http.MethodGet, rbacRules+"/"+e.r+"/versions", nil)
		items, _ := v.body["items"].([]any)
		head, _ := items[0].(map[string]any)
		want := map[string]any{"kind": "user", "name": "Board Editor", "id": authztest.ActorID("board-editor").String()}
		if v.status != http.StatusOK || head["version"] != 2.0 || !reflect.DeepEqual(head["author"], want) {
			t.Errorf("versions: %d %s, want head author %v", v.status, v.raw, want)
		}
		audit := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT actor_kind, actor_id::text FROM audit_events WHERE action = 'alert_rule.detach' AND resource_id = $1`, e.r)
		if !slices.EqualFunc(audit, [][]string{{"user", authztest.ActorID("board-editor").String()}}, slices.Equal[[]string]) {
			t.Errorf("audit %v", audit)
		}
		if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT (paused OR deleted_at IS NOT NULL)::text FROM alert_rules WHERE id = $1", e.rID); got != "false" {
			t.Error("R is paused or deleted")
		}
		if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT active_at::text FROM alert_instances WHERE rule_id = $1", e.rID); got != activeAt {
			t.Errorf("active_at %s, want %s", got, activeAt)
		}
	})
}

// TestRBACBoardEditorDetachOtherBoard (row 6 deny): a board the caller cannot write, on a rule it
// cannot write, is refused with both alternatives named.
func TestRBACBoardEditorDetachOtherBoard(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		before := e.state(t)
		r := call(t, e.h, "board-editor", http.MethodDelete, e.linkPath(e.d, "q"), nil, "If-Match", e.etag(t))
		code, hint, _ := errOf(r)
		if r.status != http.StatusForbidden || code != "forbidden" || hint["reason"] != "alert.rule.write|board.write" {
			t.Errorf("detach D/q: %d %s", r.status, r.raw)
		}
		if after := e.state(t); after != before {
			t.Errorf("state changed")
		}
	})
}

// TestRBACBoardEditorCannotSave (row 6, PUT ≠ detach): the same change by a rule save needs rule
// write.
func TestRBACBoardEditorCannotSave(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		before := e.state(t)
		r := call(t, e.h, "board-editor", http.MethodPut, rbacRules+"/"+e.r, wrap(ruleSpec(t, "Checkout p99", "payments", rbacLink{board: e.d, panel: "q"})),
			"If-Match", e.etag(t))
		code, hint, _ := errOf(r)
		if r.status != http.StatusForbidden || code != "forbidden" ||
			!reflect.DeepEqual(hint, map[string]any{"reason": "alert.rule.write", "request_access": map[string]any{"owner_team": "payments"}}) {
			t.Errorf("save: %d %s", r.status, r.raw)
		}
		if after := e.state(t); after != before {
			t.Errorf("state changed")
		}
	})
}

// TestRBACBoardOnlyDetach (Table 4.4 row 6, board write alone): a board editor who cannot read R
// detaches it from their board: 204 without the rule; If-Match is not needed and a stale one is
// ignored.
func TestRBACBoardOnlyDetach(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		r := call(t, e.h, "board-only", http.MethodDelete, e.linkPath(e.b, "p"), nil)
		if r.status != http.StatusNoContent || len(r.raw) != 0 || r.header.Get("ETag") != "" {
			t.Fatalf("detach: %d ETag %q %s", r.status, r.header.Get("ETag"), r.raw)
		}
		if got := e.links(t); !slices.Equal(got, []string{e.d + "/q"}) {
			t.Errorf("links %v, want [D/q]", got)
		}
		row := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT v.version::text, v.author_kind, coalesce(v.author_name, 'NULL') FROM alert_rule_versions v
			JOIN alert_rules r ON r.id = v.rule_id AND r.head_version = v.version WHERE r.id = $1`, e.rID)
		if !slices.EqualFunc(row, [][]string{{"2", "user", "Board Only"}}, slices.Equal[[]string]) {
			t.Errorf("head version %v", row)
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE action = 'alert_rule.detach' AND actor_id = $1",
			authztest.ActorID("board-only")); n != 1 {
			t.Errorf("%d detach audit rows, want 1", n)
		}
		// Re-linked by the local principal, then detached again with a stale If-Match.
		relink := call(t, e.gateway(t, nil, nil), "", http.MethodPut, rbacRules+"/"+e.r,
			wrap(ruleSpec(t, "Checkout p99", "payments", rbacLink{board: e.b, panel: "p"}, rbacLink{board: e.d, panel: "q"})), "If-Match", e.etag(t))
		if relink.status != http.StatusOK {
			t.Fatalf("relink: %d %s", relink.status, relink.raw)
		}
		r = call(t, e.h, "board-only", http.MethodDelete, e.linkPath(e.b, "p"), nil, "If-Match", `"1"`)
		if r.status != http.StatusNoContent || len(r.raw) != 0 || r.header.Get("ETag") != "" {
			t.Errorf("stale If-Match: %d %s", r.status, r.raw)
		}
		if got := e.links(t); !slices.Equal(got, []string{e.d + "/q"}) {
			t.Errorf("links after the second detach %v", got)
		}
	})
}

// TestRBACBoardOnlyNoReveal (no disclosure): every refusal a caller who cannot read R gets is the
// unknown uid's 404, byte for byte, never 428.
func TestRBACBoardOnlyNoReveal(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		before := e.state(t)
		rs := []rbacResp{
			call(t, e.h, "board-only", http.MethodDelete, e.linkPath(e.d, "q"), nil),
			call(t, e.h, "board-only", http.MethodDelete, e.linkPath(e.b, "x"), nil),
			call(t, e.h, "board-only", http.MethodDelete, rbacRules+"/nope/links/"+e.b+"/p", nil),
			call(t, e.h, "viewer", http.MethodDelete, e.linkPath(e.b, "p"), nil),
		}
		for i, r := range rs {
			if r.status != http.StatusNotFound || !bytes.Equal(r.raw, rs[0].raw) {
				t.Errorf("refusal %d: %d %s, want %s", i, r.status, r.raw, rs[0].raw)
			}
		}
		if code, _, _ := errOf(rs[0]); code != "not_found" {
			t.Errorf("code %s", code)
		}
		if after := e.state(t); after != before {
			t.Errorf("state changed")
		}
	})
}

// TestRBACDetachManaged (T11-019): a rule managed from its source is not detached by anyone; a
// caller who cannot read it learns nothing more about other boards.
func TestRBACDetachManaged(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET managed_by = 'git:x' WHERE id = $1", e.rID)
		before := e.state(t)
		for _, p := range []string{"payments-editor", "board-only"} {
			kv := []string{}
			if p == "payments-editor" {
				kv = []string{"If-Match", e.etag(t)}
			}
			r := call(t, e.h, p, http.MethodDelete, e.linkPath(e.b, "p"), nil, kv...)
			code, hint, _ := errOf(r)
			if r.status != http.StatusConflict || code != "conflict" || hint["reason"] != "managed" || r.body["current"] != nil {
				t.Errorf("%s: %d %s", p, r.status, r.raw)
			}
		}
		r := call(t, e.h, "board-only", http.MethodDelete, e.linkPath(e.d, "q"), nil)
		unknown := call(t, e.h, "board-only", http.MethodDelete, rbacRules+"/nope/links/"+e.b+"/p", nil)
		if r.status != http.StatusNotFound || !bytes.Equal(r.raw, unknown.raw) {
			t.Errorf("board-only D/q: %d %s", r.status, r.raw)
		}
		if after := e.state(t); after != before {
			t.Errorf("state changed")
		}
	})
}

// TestRBACDetachStaleAndMissing (detach contract): a reader's stale If-Match is 409 with the
// current head; a link not on the head is 404.
func TestRBACDetachStaleAndMissing(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		before := e.state(t)
		r := call(t, e.h, "payments-editor", http.MethodDelete, e.linkPath(e.b, "p"), nil, "If-Match", `"99"`)
		cur, _ := r.body["current"].(map[string]any)
		if r.status != http.StatusConflict || cur["uid"] != e.r {
			t.Errorf("stale: %d %s", r.status, r.raw)
		}
		r = call(t, e.h, "payments-editor", http.MethodDelete, e.linkPath(e.b, "x"), nil, "If-Match", e.etag(t))
		if r.status != http.StatusNotFound {
			t.Errorf("missing link: %d %s", r.status, r.raw)
		}
		r = call(t, e.h, "payments-editor", http.MethodDelete, e.linkPath(e.b, "p"), nil)
		if r.status != http.StatusPreconditionRequired {
			t.Errorf("no If-Match: %d %s, want 428", r.status, r.raw)
		}
		if after := e.state(t); after != before {
			t.Errorf("state changed")
		}
	})
}

// TestRBACOtherTeamWrites (rows 3/4 deny): a reader of R who writes another team's rules cannot
// save, delete, pause or move it.
func TestRBACOtherTeamWrites(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		before := e.state(t)
		links := []rbacLink{{board: e.b, panel: "p"}, {board: e.d, panel: "q"}}
		reqs := []struct {
			name, method, path string
			body               []byte
		}{
			{"save", http.MethodPut, rbacRules + "/" + e.r, wrap(ruleSpec(t, "Renamed", "payments", links...))},
			{"delete", http.MethodDelete, rbacRules + "/" + e.r, nil},
			{"pause", http.MethodPost, rbacRules + "/" + e.r + "/pause", nil},
			{"move", http.MethodPut, rbacRules + "/" + e.r, wrap(ruleSpec(t, "Checkout p99", "search", links...))},
		}
		for _, q := range reqs {
			r := call(t, e.h, "search-editor", q.method, q.path, q.body, "If-Match", e.etag(t))
			code, hint, _ := errOf(r)
			if r.status != http.StatusForbidden || code != "forbidden" || hint["reason"] != "alert.rule.write" {
				t.Errorf("%s: %d %s", q.name, r.status, r.raw)
			}
		}
		if after := e.state(t); after != before {
			t.Errorf("state changed")
		}
	})
}

// TestRBACSaveKeepsUnreadableLink (#530 §7): a save keeps a link to a board the caller cannot read
// when the link is unchanged; changing it needs board.read.
func TestRBACSaveKeepsUnreadableLink(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		r := call(t, e.h, "payments-editor", http.MethodPut, rbacRules+"/"+e.r,
			wrap(ruleSpec(t, "Checkout p99 renamed", "payments", rbacLink{board: e.b, panel: "p"}, rbacLink{board: e.d, panel: "q"})), "If-Match", e.etag(t))
		if r.status != http.StatusOK || r.body["changed"] != true {
			t.Fatalf("rename: %d %s", r.status, r.raw)
		}
		before := e.state(t)
		r = call(t, e.h, "payments-editor", http.MethodPut, rbacRules+"/"+e.r,
			wrap(ruleSpec(t, "Checkout p99 renamed", "payments", rbacLink{board: e.b, panel: "p"}, rbacLink{board: e.d, panel: "q", refs: []string{"B"}})),
			"If-Match", e.etag(t))
		code, hint, fields := errOf(r)
		if r.status != http.StatusForbidden || code != "forbidden" || !slices.Equal(fields, []string{"/spec/links/1/board rule.links.board.forbidden"}) ||
			hint["reason"] != "board.read" {
			t.Errorf("refs changed: %d %s", r.status, r.raw)
		}
		if after := e.state(t); after != before {
			t.Errorf("state changed")
		}
	})
}

// TestRBACLocalPassesAll (ALR-104 AC4, D12): without an identity or an authoriser the local
// principal does every action above.
func TestRBACLocalPassesAll(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		h := e.gateway(t, nil, nil)
		ok := func(name string, r rbacResp) rbacResp {
			t.Helper()
			if r.status < 200 || r.status > 299 {
				t.Errorf("%s: %d %s", name, r.status, r.raw)
			}
			return r
		}
		c := ok("create", call(t, h, "", http.MethodPost, rbacRules, wrap(ruleSpec(t, "Search", "search", rbacLink{board: e.d, panel: "q"})), "Idempotency-Key", "k-local"))
		ok("replay", call(t, h, "", http.MethodPost, rbacRules, wrap(ruleSpec(t, "Search", "search", rbacLink{board: e.d, panel: "q"})), "Idempotency-Key", "k-local"))
		uid, _ := c.body["uid"].(string)
		ok("list", call(t, h, "", http.MethodGet, rbacRules, nil))
		for _, p := range []string{"", "/versions", "/versions/1", "/history", "/notifications"} {
			ok("GET "+p, call(t, h, "", http.MethodGet, rbacRules+"/"+e.r+p, nil))
		}
		inst := ok("instances", call(t, h, "", http.MethodGet, "/api/dash/v1/alerting/instances", nil))
		items, _ := inst.body["items"].([]any)
		if len(items) != 1 {
			t.Fatalf("instances %s", inst.raw)
		}
		id, _ := items[0].(map[string]any)["instance"].(string)
		ok("instance", call(t, h, "", http.MethodGet, rbacRules+"/"+e.r+"/instances/"+id, nil))
		for _, b := range []string{e.b, e.d} {
			r := ok("overlays", call(t, h, "", http.MethodGet, "/api/dash/v1/alerting/boards/"+b+"/overlays"+window(), nil))
			if got := uidsOf(r, "rules"); !slices.Contains(got, e.r) {
				t.Errorf("overlays of %s: %v", b, got)
			}
		}
		ok("save", call(t, h, "", http.MethodPut, rbacRules+"/"+e.r,
			wrap(ruleSpec(t, "Renamed", "search", rbacLink{board: e.b, panel: "p"}, rbacLink{board: e.d, panel: "q", refs: []string{"B"}})), "If-Match", e.etag(t)))
		d := ok("detach", call(t, h, "", http.MethodDelete, e.linkPath(e.b, "p"), nil, "If-Match", e.etag(t)))
		if d.status != http.StatusOK {
			t.Errorf("detach: %d, want 200 (the local principal reads every rule)", d.status)
		}
		ok("pause", call(t, h, "", http.MethodPost, rbacRules+"/"+e.r+"/pause", nil, "If-Match", e.etag(t)))
		ok("resume", call(t, h, "", http.MethodPost, rbacRules+"/"+e.r+"/resume", nil, "If-Match", e.etag(t)))
		ok("delete other", call(t, h, "", http.MethodDelete, rbacRules+"/"+uid, nil, "If-Match", c.header.Get("ETag")))
		ok("delete", call(t, h, "", http.MethodDelete, rbacRules+"/"+e.r, nil, "If-Match", e.etag(t)))
		// The local principal is never a fixture principal, even with the header.
		if r := call(t, e.h, "local", http.MethodGet, rbacRules+"/"+e.r+"/history", nil); r.status != http.StatusNotFound {
			t.Errorf("X-Test-Principal local on the fixture gateway: %d, want 404", r.status)
		}
	})
}

// movingRules is the rule service with a concurrent save landing just before each read: the
// rule moves to team search between any permission check made before the read and the read
// itself (review r1 #1).
type movingRules struct {
	core.AlertRules
	move func()
}

func (m movingRules) GetRule(ctx context.Context, rc *core.RequestCtx, uid string) (core.AlertRule, error) {
	m.move()
	return m.AlertRules.GetRule(ctx, rc, uid)
}

func (m movingRules) ListVersions(ctx context.Context, rc *core.RequestCtx, uid string, before int64, limit int) ([]core.RuleVersionInfo, core.RuleAuthzRef, error) {
	m.move()
	return m.AlertRules.ListVersions(ctx, rc, uid, before, limit)
}

func (m movingRules) GetVersion(ctx context.Context, rc *core.RequestCtx, uid string, n int64) (core.RuleVersion, error) {
	m.move()
	return m.AlertRules.GetVersion(ctx, rc, uid, n)
}

// movingHistory is the history service with the same concurrent move before each rule read.
type movingHistory struct {
	core.AlertHistory
	move func()
}

func (m movingHistory) Instance(ctx context.Context, rc *core.RequestCtx, ruleUID, instance string) (core.AlertInstance, error) {
	m.move()
	return m.AlertHistory.Instance(ctx, rc, ruleUID, instance)
}

func (m movingHistory) Transitions(ctx context.Context, rc *core.RequestCtx, q core.HistoryQuery) (core.TransitionPage, error) {
	m.move()
	return m.AlertHistory.Transitions(ctx, rc, q)
}

func (m movingHistory) Notifications(ctx context.Context, rc *core.RequestCtx, q core.HistoryQuery) (core.NotificationPage, error) {
	m.move()
	return m.AlertHistory.Notifications(ctx, rc, q)
}

// TestRBACReadRacesMove (review r1 #1, T16-036): a read is authorised against the rule it returns.
// A caller who reads payments' rules by team asks for R while a concurrent save moves R to team
// search, landing after any check made before the read: every rule read answers the unknown
// rule's 404, never the moved head, its versions or its history.
func TestRBACReadRacesMove(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		pol, err := redact.NewLoader(redact.LoaderOptions{})
		if err != nil {
			t.Fatal(err)
		}
		local := rules.New(e.db, nil)
		hist := history.New(e.db, pol, e.sec)
		// The instance id, read before anything moves.
		inst := call(t, e.gateway(t, nil, nil), "", http.MethodGet, "/api/dash/v1/alerting/instances", nil)
		items, _ := inst.body["items"].([]any)
		if len(items) != 1 {
			t.Fatalf("instances %s", inst.raw)
		}
		id, _ := items[0].(map[string]any)["instance"].(string)
		reads := []string{"", "/versions", "/versions/1", "/history", "/notifications", "/instances/" + id}
		// Before the move the viewer reads every one of them.
		for _, p := range reads {
			if r := call(t, e.h, "payments-viewer", http.MethodGet, rbacRules+"/"+e.r+p, nil); r.status != http.StatusOK {
				t.Fatalf("before the move, GET …%s: %d %s", p, r.status, r.raw)
			}
		}
		const moved = "Moved to search"
		for _, p := range reads {
			t.Run(strings.TrimPrefix(p, "/"), func(t *testing.T) {
				// Back to payments, then the move lands inside the request.
				cur, err := local.GetRule(rbacCtx(t), e.localRC(), e.r)
				if err != nil {
					t.Fatal(err)
				}
				back := ruleSpec(t, "Checkout p99", "payments", rbacLink{board: e.b, panel: "p"}, rbacLink{board: e.d, panel: "q"})
				if _, err := local.SaveRule(rbacCtx(t), e.localRC(), e.r, cur.ETag, back); err != nil {
					t.Fatal(err)
				}
				move := func() {
					cur, err := local.GetRule(rbacCtx(t), e.localRC(), e.r)
					if err != nil {
						t.Fatal(err)
					}
					to := ruleSpec(t, moved, "search", rbacLink{board: e.b, panel: "p"}, rbacLink{board: e.d, panel: "q"})
					if _, err := local.SaveRule(rbacCtx(t), e.localRC(), e.r, cur.ETag, to); err != nil {
						t.Fatal(err)
					}
				}
				pol, err := redact.NewLoader(redact.LoaderOptions{})
				if err != nil {
					t.Fatal(err)
				}
				h := gateway.New(gateway.Deps{Logger: slog.New(slog.DiscardHandler), AlertRules: movingRules{AlertRules: e.rules, move: move},
					AlertHistory: movingHistory{AlertHistory: hist, move: move}, AlertOverlays: overlays.New(e.db, pol, authz.ReadFilter(e.fx)),
					Authz: e.fx, Identify: authztest.Identify, Org: e.org})
				r := call(t, h, "payments-viewer", http.MethodGet, rbacRules+"/"+e.r+p, nil)
				if r.status != http.StatusNotFound || bytes.Contains(r.raw, []byte(moved)) || bytes.Contains(r.raw, []byte("search")) {
					t.Errorf("GET …%s with the move inside the request: %d %s, want 404", p, r.status, r.raw)
				}
			})
		}
	})
}

// movingAuthz is the fixture authoriser with a concurrent save landing at its first answer: with
// after, just after it computes the readable set (a rule leaves the caller's teams once the set is
// known); else just before any answer (a rule joins them after the protected data was read)
// (review r2 #1).
type movingAuthz struct {
	*authztest.Fixture
	move  func()
	after bool
	once  sync.Once
}

func (m *movingAuthz) ReadableRules(ctx context.Context, rc *core.RequestCtx) (core.RuleSet, error) {
	if !m.after {
		m.once.Do(m.move)
	}
	set, err := m.Fixture.ReadableRules(ctx, rc)
	if m.after {
		m.once.Do(m.move)
	}
	return set, err
}

func (m *movingAuthz) RuleAllowed(ctx context.Context, rc *core.RequestCtx, p core.Permission, r core.RuleAuthzRef) (bool, error) {
	if !m.after {
		m.once.Do(m.move)
	}
	return m.Fixture.RuleAllowed(ctx, rc, p, r)
}

// TestRBACListRacesMove (review r2 #1, T16-036, T11-024): the rule list, the instance list, the
// board overlays and the push link are authorised against the rule as their own snapshot saw it.
// A rule that leaves the caller's team after the readable set is known is not listed with its new
// content; a rule that joins it after its restricted content was read does not reveal that
// content.
func TestRBACListRacesMove(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		local := rules.New(e.db, nil)
		pol, err := redact.NewLoader(redact.LoaderOptions{})
		if err != nil {
			t.Fatal(err)
		}
		hist := history.New(e.db, pol, e.sec)
		save := func(title, team string) {
			t.Helper()
			cur, err := local.GetRule(rbacCtx(t), e.localRC(), e.r)
			if err != nil {
				t.Fatal(err)
			}
			spec := ruleSpec(t, title, team, rbacLink{board: e.b, panel: "p"}, rbacLink{board: e.d, panel: "q"})
			if _, err := local.SaveRule(rbacCtx(t), e.localRC(), e.r, cur.ETag, spec); err != nil {
				t.Fatal(err)
			}
		}
		// handler is the fixture gateway whose authoriser moves R (from, to) inside the request.
		handler := func(after bool, title, team string) http.Handler {
			m := &movingAuthz{Fixture: e.fx, after: after, move: func() { save(title, team) }}
			return gateway.New(gateway.Deps{Logger: slog.New(slog.DiscardHandler), AlertRules: e.rules, AlertHistory: hist,
				AlertOverlays: overlays.New(e.db, pol, authz.ReadFilter(m)), Authz: m, Identify: authztest.Identify, Org: e.org})
		}
		overlaysPath := "/api/dash/v1/alerting/boards/" + e.b + "/overlays" + window()
		link, ok := pushlink.ForAlert(e.r, "00000000000000a1", time.Now().Add(-time.Hour), nil, time.Now())
		if !ok {
			t.Fatal("no push link")
		}

		// Payments → search once the readable set holds R.
		const moved = "Moved to search"
		t.Run("leaves", func(t *testing.T) {
			type req struct{ name, path string }
			for _, q := range []req{{"rules", rbacRules}, {"instances", "/api/dash/v1/alerting/instances"}, {"overlays", overlaysPath}} {
				save("Checkout p99", "payments")
				r := call(t, handler(true, moved, "search"), "payments-viewer", http.MethodGet, q.path, nil)
				if r.status != http.StatusOK || bytes.Contains(r.raw, []byte(moved)) {
					t.Errorf("%s: %d %s, want no moved content", q.name, r.status, r.raw)
				}
				if q.name != "overlays" && slices.Contains(uidsOf(r, "items"), e.r) {
					t.Errorf("%s: %s lists R after it left the caller's team", q.name, r.raw)
				}
				// Nor does it count it (review r3 #1): the facets are over the same rules as the rows.
				if q.name == "rules" && !reflect.DeepEqual(r.body["facets"], map[string]any{"linked": 0.0, "standalone": 0.0, "unlinked": 0.0, "drifted": 0.0}) {
					t.Errorf("rules: facets %v count R after it left the caller's team", r.body["facets"])
				}
			}
		})

		// Search → payments after R's restricted content was read.
		const restricted = "Restricted title"
		t.Run("joins", func(t *testing.T) {
			for _, q := range []struct{ name, path string }{{"rules", rbacRules}, {"overlays", overlaysPath}, {"push link", link.Path()}} {
				save(restricted, "search")
				r := call(t, handler(false, "Now payments", "payments"), "payments-viewer", http.MethodGet, q.path, nil)
				if bytes.Contains(r.raw, []byte(restricted)) {
					t.Errorf("%s: %d %s reveals the restricted content", q.name, r.status, r.raw)
				}
				if q.name == "push link" && (r.status != http.StatusNotFound || r.header.Get("Location") != "") {
					t.Errorf("push link: %d Location %q, want the unknown rule's 404", r.status, r.header.Get("Location"))
				}
			}
		})
	})
}

// TestRBACListSkipsDroppedPage (review r3 #2): a page whose every row the re-check drops does not
// end the list; the service reads on to the next readable rule, and its cursor is never a dropped
// row.
func TestRBACListSkipsDroppedPage(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		local := rules.New(e.db, nil)
		var newer []string
		for _, title := range []string{"Newer one", "Newer two"} {
			r, err := local.CreateRule(rbacCtx(t), e.localRC(), ruleSpec(t, title, "payments"))
			if err != nil {
				t.Fatal(err)
			}
			newer = append(newer, r.UID)
		}
		// Every rule but R is dropped by the re-check: the first two pages of one row are dropped.
		check := func(_ context.Context, _ *core.RequestCtx, refs []core.RuleAuthzRef) ([]uuid.UUID, error) {
			out := []uuid.UUID{}
			for _, r := range refs {
				if r.ID == e.rID {
					out = append(out, r.ID)
				}
			}
			return out, nil
		}
		items, next, _, err := e.rules.ListRules(rbacCtx(t), e.localRC(), core.RuleFilter{Readable: core.AllRules, ReadCheck: check, Limit: 1})
		if err != nil {
			t.Fatal(err)
		}
		if len(items) != 1 || items[0].UID != e.r || next != nil {
			t.Errorf("items %v next %v, want R and the end (newer %v dropped)", items, next, newer)
		}
		// Dropped rows after the last kept one: the cursor is the kept row, never a dropped one.
		only := func(_ context.Context, _ *core.RequestCtx, refs []core.RuleAuthzRef) ([]uuid.UUID, error) {
			out := []uuid.UUID{}
			for _, r := range refs {
				if r.UID == newer[1] {
					out = append(out, r.ID)
				}
			}
			return out, nil
		}
		items, next, _, err = e.rules.ListRules(rbacCtx(t), e.localRC(), core.RuleFilter{Readable: core.AllRules, ReadCheck: only, Limit: 2})
		if err != nil {
			t.Fatal(err)
		}
		if len(items) != 1 || items[0].UID != newer[1] || (next != nil && next.UID != newer[1]) {
			t.Errorf("items %v next %+v, want the newest rule and a cursor at it", items, next)
		}
	})
}
