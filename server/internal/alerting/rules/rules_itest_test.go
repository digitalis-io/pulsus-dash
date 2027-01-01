//go:build itest

package rules

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/zeebo/xxh3"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	boardspec "github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-store (plan #524 Part A §5).

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

func testSeed() (core.BootstrapSeed, error) {
	return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
		Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
}

// env is a migrated, seeded database, the rule and board services over its app role, and the
// gateway over the rule service for the bootstrap organisation.
type env struct {
	db     *storetest.TestDB
	app    *store.Db
	svc    *Service
	boards *boards.Service
	org    core.OrgID
}

func newEnv(t *testing.T, c storetest.Cluster) *env {
	t.Helper()
	db := storetest.NewDB(t, c)
	if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: testSeed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	d, err := store.Open(itestCtx(t), db.AppURL, 8)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(d.Close)
	st, err := d.InstallState(itestCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	return &env{db: db, app: d, svc: New(d, nil), boards: boards.New(d, nil), org: st.BootstrapOrg}
}

func (e *env) rc(org core.OrgID) *core.RequestCtx {
	return &core.RequestCtx{Org: org, Actor: core.LocalActor(), RequestID: "itest-rule", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
}

func (e *env) newOrg(t *testing.T, slug string) core.OrgID {
	t.Helper()
	org, _ := core.NewOrgID()
	storetest.Exec(t, e.db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $2)", uuid.UUID(org), slug)
	return org
}

func (e *env) binding(t *testing.T, org core.OrgID, slug string) {
	t.Helper()
	id, _ := core.NewID()
	storetest.Exec(t, e.db.SuperURL, "INSERT INTO tenant_bindings (org_id, id, slug, datasource_url) VALUES ($1, $2, $3, 'http://localhost:9')",
		uuid.UUID(org), id, slug)
}

// handler is the gateway over svc for org.
func handler(svc core.AlertRules, org core.OrgID) http.Handler {
	return gateway.New(gateway.Deps{AlertRules: svc, Org: org})
}

type resp struct {
	status int
	header http.Header
	body   map[string]any
	raw    []byte
}

func do(t *testing.T, h http.Handler, method, path string, body []byte, ifMatch string) resp {
	t.Helper()
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	if ifMatch != "" {
		req.Header.Set("If-Match", ifMatch)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	out := resp{status: rec.Code, header: rec.Header(), raw: rec.Body.Bytes()}
	if len(out.raw) > 0 {
		_ = json.Unmarshal(out.raw, &out.body)
	}
	return out
}

func envelope(spec []byte) []byte { return append(append([]byte(`{"spec":`), spec...), '}') }

const rulesPath = "/api/dash/v1/alerting/rules"

// specMap is the standalone fixture as a map, changed by mod.
func specMap(t *testing.T, mod func(m map[string]any)) []byte {
	t.Helper()
	b, err := os.ReadFile("../../../../wire/fixtures/alert-rule-spec/valid-standalone.json")
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	if mod != nil {
		mod(m)
	}
	out, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func fieldsOf(r resp) []string {
	e, _ := r.body["error"].(map[string]any)
	fs, _ := e["fields"].([]any)
	var out []string
	for _, f := range fs {
		m, _ := f.(map[string]any)
		out = append(out, fmt.Sprint(m["pointer"])+" "+fmt.Sprint(m["message_key"]))
	}
	return out
}

// counts are the rows of the three rule tables and audit_events, as the superuser.
func (e *env) counts(t *testing.T) [4]int64 {
	t.Helper()
	var out [4]int64
	for i, table := range []string{"alert_rules", "alert_rule_versions", "alert_rule_links", "audit_events"} {
		out[i] = storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM "+table)
	}
	return out
}

// listen LISTENs on dash_alerting_rules on its own connection.
func (e *env) listen(t *testing.T) *storetest.Listener {
	t.Helper()
	return storetest.Listen(t, e.db.SuperURL, "dash_alerting_rules")
}

func (e *env) ruleID(t *testing.T, uid string) string {
	t.Helper()
	return storetest.QueryString(t, e.db.SuperURL, "SELECT id::text FROM alert_rules WHERE uid = $1", uid)
}

// headOf reads (head_version, etag) of a rule as the superuser.
func (e *env) headOf(t *testing.T, uid string) string {
	t.Helper()
	return storetest.QueryString(t, e.db.SuperURL, "SELECT head_version || '/' || etag FROM alert_rules WHERE uid = $1", uid)
}

func create(t *testing.T, h http.Handler, spec []byte) resp {
	t.Helper()
	r := do(t, h, http.MethodPost, rulesPath, envelope(spec), "")
	if r.status != http.StatusCreated {
		t.Fatalf("POST: %d %s", r.status, r.raw)
	}
	return r
}

func uidOf(r resp) string { s, _ := r.body["uid"].(string); return s }

func TestRuleStoreCRUD(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			v1 := specMap(t, nil)
			r := create(t, h, v1)
			uid := uidOf(r)
			if r.body["version"] != float64(1) || r.header.Get("ETag") != `"1"` || r.header.Get("Location") != rulesPath+"/"+uid || r.body["etag"] != "1" {
				t.Fatalf("POST: version %v ETag %q Location %q", r.body["version"], r.header.Get("ETag"), r.header.Get("Location"))
			}
			v2 := specMap(t, func(m map[string]any) { m["condition"].(map[string]any)["value"] = 0.05 })
			r = do(t, h, http.MethodPut, rulesPath+"/"+uid, envelope(v2), `"1"`)
			if r.status != http.StatusOK || r.header.Get("ETag") != `"2"` || r.body["changed"] != true {
				t.Fatalf("PUT 1: %d %s", r.status, r.raw)
			}
			if rule, _ := r.body["rule"].(map[string]any); rule["version"] != float64(2) {
				t.Fatalf("PUT 1: rule %v, want version 2", r.body["rule"])
			}
			r = do(t, h, http.MethodPut, rulesPath+"/"+uid, envelope(v2), `"1"`)
			if cur, _ := r.body["current"].(map[string]any); r.status != http.StatusConflict || cur["version"] != float64(2) || r.body["submitted"] == nil {
				t.Fatalf("stale PUT: %d %s", r.status, r.raw)
			}
			if got := e.headOf(t, uid); got != "2/2" {
				t.Fatalf("head after 409 = %s, want 2/2", got)
			}
			r = do(t, h, http.MethodPut, rulesPath+"/"+uid, envelope(v2), `"2"`)
			if r.status != http.StatusOK || r.body["changed"] != false || r.header.Get("ETag") != `"2"` {
				t.Fatalf("unchanged PUT: %d %s", r.status, r.raw)
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_versions"); n != 2 {
				t.Fatalf("%d versions, want 2", n)
			}
			r = do(t, h, http.MethodGet, rulesPath+"/"+uid+"/versions", nil, "")
			items, _ := r.body["items"].([]any)
			var got []float64
			for _, it := range items {
				got = append(got, it.(map[string]any)["version"].(float64))
			}
			if r.status != http.StatusOK || !slices.Equal(got, []float64{2, 1}) {
				t.Fatalf("versions: %d %v", r.status, got)
			}
			r = do(t, h, http.MethodGet, rulesPath+"/"+uid+"/versions/1", nil, "")
			spec, _ := json.Marshal(r.body["spec"])
			want, _ := boardspec.Canonical(v1)
			gotC, _ := boardspec.Canonical(spec)
			if r.status != http.StatusOK || !bytes.Equal(gotC, want) || r.body["source"] != "ui" {
				t.Fatalf("versions/1: %d %s, want spec %s", r.status, r.raw, want)
			}
			if r := do(t, h, http.MethodGet, rulesPath+"/"+uid+"/versions/3", nil, ""); r.status != http.StatusNotFound {
				t.Fatalf("versions/3: %d, want 404", r.status)
			}
			r = do(t, h, http.MethodGet, rulesPath+"/"+uid, nil, "")
			if r.status != http.StatusOK || r.body["version"] != float64(2) || r.header.Get("ETag") != `"2"` {
				t.Fatalf("GET: %d %s", r.status, r.raw)
			}
		})
	}
}

// boardAt saves a board with panel p-1 (rate(x[5m])) until its head is version n, and returns its uid.
func (e *env) boardAt(t *testing.T, org core.OrgID, n int) string {
	t.Helper()
	spec := func(i int) []byte {
		b, _ := json.Marshal(map[string]any{"title": "Checkout " + strconv.Itoa(i), "sections": []any{},
			"panels": []any{map[string]any{"id": "p-1", "title": "Rate", "grid": map[string]int{"x": 0, "y": 0, "w": 6, "h": 8},
				"query": map[string]string{"lang": "promql", "text": "rate(x[5m])"}, "vis": map[string]string{"kind": "line"}}}})
		return b
	}
	b, err := e.boards.CreateBoard(itestCtx(t), e.rc(org), spec(1))
	if err != nil {
		t.Fatal(err)
	}
	for i := 2; i <= n; i++ {
		if _, err := e.boards.SaveBoard(itestCtx(t), e.rc(org), b.UID, int64(i-1), spec(i), ""); err != nil {
			t.Fatalf("save %d: %v", i, err)
		}
	}
	return b.UID
}

func linkedSpec(t *testing.T, board, panelHash string) []byte {
	return specMap(t, func(m map[string]any) {
		m["queries"] = []any{map[string]any{"ref": "A", "lang": "promql", "text": "rate(x[5m])"}}
		m["condition"] = map[string]any{"type": "threshold", "ref": "A", "op": "above", "value": 1}
		m["links"] = []any{map[string]any{"board": board, "panel": "p-1", "refs": []string{"A"}, "origin": true,
			"source": map[string]any{"boardVersion": 42, "queryHash": panelHash}}}
	})
}

func TestRuleStoreLinkedV42(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			buid := e.boardAt(t, e.org, 42)
			before := storetest.QueryRows(t, e.db.SuperURL, "SELECT b.head_version::text, b.etag::text, v.spec::text FROM boards b JOIN board_versions v ON v.board_id = b.id AND v.version = b.head_version WHERE b.uid = $1", buid)
			head, err := e.boards.GetBoard(itestCtx(t), e.rc(e.org), buid)
			if err != nil {
				t.Fatal(err)
			}
			var bs boardspec.Board
			if err := json.Unmarshal(head.Spec, &bs); err != nil {
				t.Fatal(err)
			}
			panelHash, err := alertlinks.QueryHash(alertlinks.PanelQueries(bs.Panels[0]), []string{"A"})
			if err != nil {
				t.Fatal(err)
			}
			r := create(t, h, linkedSpec(t, buid, panelHash))
			uid := uidOf(r)
			after := storetest.QueryRows(t, e.db.SuperURL, "SELECT b.head_version::text, b.etag::text, v.spec::text FROM boards b JOIN board_versions v ON v.board_id = b.id AND v.version = b.head_version WHERE b.uid = $1", buid)
			if before[0][0] != "42" || !slices.Equal(before[0], after[0]) || strings.Contains(after[0][2], uid) {
				t.Fatalf("board before %v after %v, want head 42 unchanged with no rule uid", before[0][:2], after[0][:2])
			}
			// #579: the row is computed at the save, in sync with the board head (42).
			rows := storetest.QueryRows(t, e.db.SuperURL, `SELECT link_state, source_board_version::text, (source_query_hash = rule_query_hash)::text,
				coalesce((panel_query_hash = source_query_hash)::text, 'NULL'), coalesce(drift, 'NULL'), coalesce(unlinked_reason, 'NULL'), (checked_at IS NOT NULL)::text,
				board_uid, panel_id, array_to_string(refs, ','), origin::text, coalesce(checked_board_version::text, 'NULL') FROM alert_rule_links`)
			want := []string{"inSync", "42", "true", "true", "NULL", "NULL", "true", buid, "p-1", "A", "true", "42"}
			if len(rows) != 1 || !slices.Equal(rows[0], want) {
				t.Fatalf("link rows %v, want [%v]", rows, want)
			}
			ls, _ := r.body["linkStatus"].([]any)
			if len(ls) != 1 {
				t.Fatalf("linkStatus %v", r.body["linkStatus"])
			}
			l0 := ls[0].(map[string]any)
			if l0["state"] != "inSync" || l0["boardTitle"] != "Checkout 42" || l0["board"] != buid || l0["panel"] != "p-1" {
				t.Fatalf("linkStatus[0] %v", l0)
			}
		})
	}
}

func TestRuleStoreUnknownBoard(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			r := create(t, h, linkedSpec(t, "no-such-board", "sha256:"+strings.Repeat("0", 64)))
			ls, _ := r.body["linkStatus"].([]any)
			if len(ls) != 1 {
				t.Fatalf("linkStatus %v", r.body["linkStatus"])
			}
			l0 := ls[0].(map[string]any)
			if _, has := l0["boardTitle"]; has || l0["state"] != "unlinked" || l0["reason"] != "boardMissing" {
				t.Fatalf("linkStatus[0] %v, want unlinked boardMissing without boardTitle", l0)
			}
			if s := storetest.QueryString(t, e.db.SuperURL, "SELECT link_state || '/' || unlinked_reason FROM alert_rule_links WHERE board_uid = 'no-such-board'"); s != "unlinked/boardMissing" {
				t.Fatalf("link_state %q", s)
			}
		})
	}
}

type denyScope struct{ calls int }

func (d *denyScope) Cover(context.Context, *core.RequestCtx, string, []rulespec.Query) error {
	d.calls++
	return core.ErrScopeDenied
}

func TestRuleStoreScopeDenied(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			uid := uidOf(create(t, handler(e.svc, e.org), specMap(t, nil)))
			l := e.listen(t)
			before, head := e.counts(t), e.headOf(t, uid)
			deny := &denyScope{}
			svc := NewWithScope(e.app, nil, deny)
			changed := specMap(t, func(m map[string]any) { m["title"] = "changed" })
			if _, err := svc.CreateRule(itestCtx(t), e.rc(e.org), specMap(t, nil)); !errors.Is(err, core.ErrScopeDenied) {
				t.Fatalf("create: %v, want ErrScopeDenied", err)
			}
			if _, err := svc.SaveRule(itestCtx(t), e.rc(e.org), uid, 1, changed); !errors.Is(err, core.ErrScopeDenied) {
				t.Fatalf("save: %v, want ErrScopeDenied", err)
			}
			if deny.calls != 2 {
				t.Fatalf("Cover called %d times, want 2", deny.calls)
			}
			// The production gate with a restricted scope.
			rc := e.rc(e.org)
			rc.Scope = core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"service": {"checkout"}}})
			if _, err := e.svc.CreateRule(itestCtx(t), rc, specMap(t, nil)); !errors.Is(err, core.ErrScopeDenied) {
				t.Fatalf("ScopeGate create: %v, want ErrScopeDenied", err)
			}
			if _, err := e.svc.SaveRule(itestCtx(t), rc, uid, 1, changed); !errors.Is(err, core.ErrScopeDenied) {
				t.Fatalf("ScopeGate save: %v, want ErrScopeDenied", err)
			}
			if after := e.counts(t); after != before {
				t.Fatalf("counts %v, want %v", after, before)
			}
			if got := e.headOf(t, uid); got != head {
				t.Fatalf("head %s, want %s", got, head)
			}
			if p := l.Next(t, 500*time.Millisecond); p != "" {
				t.Fatalf("NOTIFY %q, want none", p)
			}
		})
	}
}

func TestRuleStoreTenant(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.binding(t, e.org, "demo")
			e.binding(t, e.org, "prod")
			h := handler(e.svc, e.org)
			r := create(t, h, specMap(t, func(m map[string]any) { m["tenant"] = "prod" }))
			if s := storetest.QueryString(t, e.db.SuperURL, "SELECT v.spec->>'tenant' FROM alert_rule_versions v JOIN alert_rules r ON r.id = v.rule_id WHERE r.uid = $1", uidOf(r)); s != "prod" {
				t.Fatalf("stored tenant %q, want prod", s)
			}
			r = create(t, h, specMap(t, nil))
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_versions v JOIN alert_rules r ON r.id = v.rule_id WHERE r.uid = $1 AND v.spec ? 'tenant'", uidOf(r)); n != 0 {
				t.Fatalf("absent tenant stored a tenant key")
			}
			before := e.counts(t)
			r = do(t, h, http.MethodPost, rulesPath, envelope(specMap(t, func(m map[string]any) { m["tenant"] = "nope" })), "")
			if f := fieldsOf(r); r.status != http.StatusBadRequest || !slices.Equal(f, []string{"/tenant rule.tenant.unknown"}) {
				t.Fatalf("tenant nope: %d %v", r.status, f)
			}
			if after := e.counts(t); after != before {
				t.Fatalf("counts %v, want %v", after, before)
			}
			orgB := e.newOrg(t, "org-b")
			e.binding(t, orgB, "other")
			r = do(t, handler(e.svc, orgB), http.MethodPost, rulesPath, envelope(specMap(t, func(m map[string]any) { m["tenant"] = "prod" })), "")
			if f := fieldsOf(r); r.status != http.StatusBadRequest || !slices.Equal(f, []string{"/tenant rule.tenant.unknown"}) {
				t.Fatalf("org B with org A's slug: %d %v", r.status, f)
			}
			// A save onto an unknown tenant is refused too, and rolled back.
			uid := uidOf(create(t, h, specMap(t, nil)))
			head := e.headOf(t, uid)
			r = do(t, h, http.MethodPut, rulesPath+"/"+uid, envelope(specMap(t, func(m map[string]any) { m["tenant"] = "nope" })), `"1"`)
			if f := fieldsOf(r); r.status != http.StatusBadRequest || !slices.Equal(f, []string{"/tenant rule.tenant.unknown"}) || e.headOf(t, uid) != head {
				t.Fatalf("save tenant nope: %d %v", r.status, f)
			}
		})
	}
}

func TestRuleStoreNULAndMalformed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			uid := uidOf(create(t, h, specMap(t, nil)))
			l := e.listen(t)
			before, head := e.counts(t), e.headOf(t, uid)
			nulTitle := bytes.Replace(specMap(t, nil), []byte(`"title":"Checkout 5xx ratio"`), []byte(`"title":"a\u0000b"`), 1)
			r := do(t, h, http.MethodPost, rulesPath, envelope(nulTitle), "")
			if f := fieldsOf(r); r.status != http.StatusBadRequest || !slices.Equal(f, []string{"/title rule.text.nul"}) {
				t.Fatalf("NUL title: %d %v", r.status, f)
			}
			nulText := specMap(t, func(m map[string]any) { m["queries"].([]any)[0].(map[string]any)["text"] = "up\u0000" })
			r = do(t, h, http.MethodPut, rulesPath+"/"+uid, envelope(nulText), `"1"`)
			if f := fieldsOf(r); r.status != http.StatusBadRequest || !slices.Equal(f, []string{"/queries/0/text rule.text.nul"}) {
				t.Fatalf("NUL text: %d %v", r.status, f)
			}
			lone := bytes.Replace(specMap(t, nil), []byte(`"title":"Checkout 5xx ratio"`), []byte(`"title":"a\ud800"`), 1)
			r = do(t, h, http.MethodPost, rulesPath, envelope(lone), "")
			if f := fieldsOf(r); r.status != http.StatusBadRequest || !slices.Equal(f, []string{" rule.text.malformed"}) {
				t.Fatalf("lone surrogate: %d %v", r.status, f)
			}
			if after := e.counts(t); after != before {
				t.Fatalf("counts %v, want %v", after, before)
			}
			if got := e.headOf(t, uid); got != head {
				t.Fatalf("head %s, want %s", got, head)
			}
			if p := l.Next(t, 500*time.Millisecond); p != "" {
				t.Fatalf("NOTIFY %q, want none", p)
			}
		})
	}
}

func TestRuleStoreRLS(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			hA := handler(e.svc, e.org)
			buid := e.boardAt(t, e.org, 1)
			uidA := uidOf(create(t, hA, linkedSpec(t, buid, "sha256:"+strings.Repeat("1", 64))))
			orgB := e.newOrg(t, "org-b")
			hB := handler(e.svc, orgB)
			if r := do(t, hB, http.MethodGet, rulesPath+"/"+uidA, nil, ""); r.status != http.StatusNotFound {
				t.Fatalf("B GET A's rule: %d, want 404", r.status)
			}
			r := do(t, hB, http.MethodGet, rulesPath, nil, "")
			items, _ := r.body["items"].([]any)
			facets, _ := r.body["facets"].(map[string]any)
			if r.status != http.StatusOK || len(items) != 0 || facets["linked"] != float64(0) || facets["standalone"] != float64(0) {
				t.Fatalf("B list: %d %s", r.status, r.raw)
			}
			if r := do(t, hB, http.MethodGet, rulesPath+"/"+uidA+"/versions", nil, ""); r.status != http.StatusNotFound {
				t.Fatalf("B versions of A's rule: %d, want 404", r.status)
			}
			if r := do(t, hB, http.MethodDelete, rulesPath+"/"+uidA, nil, `"1"`); r.status != http.StatusNotFound {
				t.Fatalf("B DELETE A's rule: %d, want 404", r.status)
			}
			r = create(t, hB, linkedSpec(t, buid, "sha256:"+strings.Repeat("1", 64)))
			ls, _ := r.body["linkStatus"].([]any)
			if len(ls) != 1 {
				t.Fatalf("B linkStatus %v", r.body["linkStatus"])
			}
			if _, has := ls[0].(map[string]any)["boardTitle"]; has {
				t.Fatalf("B's link to A's board uid has a boardTitle: %v", ls[0])
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM audit_events WHERE org_id = $1 AND resource_id = $2", uuid.UUID(orgB), uidA); n != 0 {
				t.Fatalf("%d org-B audit rows name A's rule", n)
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM audit_events WHERE org_id = $1 AND resource_kind = 'alert_rule'", uuid.UUID(e.org)); n != 1 {
				t.Fatalf("%d org-A rule audit rows, want 1", n)
			}
		})
	}
}

func TestRuleStoreRowFacts(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			linked := linkedSpec(t, "some-board", "sha256:"+strings.Repeat("2", 64))
			uid := uidOf(create(t, h, linked))
			id := uuid.MustParse(e.ruleID(t, uid))
			row := storetest.QueryRows(t, e.db.SuperURL, `SELECT r.shard::text, r.owner_sa_id::text, f.uid, r.kind, r.title, coalesce(r.owner_team_id::text, 'NULL'), r.paused::text
				FROM alert_rules r JOIN folders f ON f.org_id = r.org_id AND f.id = r.folder_id WHERE r.uid = $1`, uid)
			wantShard := strconv.FormatUint(xxh3.Hash(id[:])%256, 10)
			want := []string{wantShard, core.LocalPrincipalID.String(), "root", "threshold", "Checkout 5xx ratio", "NULL", "false"}
			if len(row) != 1 || !slices.Equal(row[0], want) {
				t.Fatalf("row %v, want %v", row, want)
			}
			r := do(t, h, http.MethodPut, rulesPath+"/"+uid, envelope(bytes.Replace(linked, []byte(`"title":"Checkout 5xx ratio"`), []byte(`"title":"Renamed"`), 1)), `"1"`)
			if r.status != http.StatusOK {
				t.Fatalf("PUT: %d %s", r.status, r.raw)
			}
			if r := do(t, h, http.MethodDelete, rulesPath+"/"+uid, nil, `"1"`); r.status != http.StatusConflict {
				t.Fatalf("stale DELETE: %d, want 409", r.status)
			}
			if r := do(t, h, http.MethodDelete, rulesPath+"/"+uid, nil, `"2"`); r.status != http.StatusNoContent {
				t.Fatalf("DELETE: %d %s", r.status, r.raw)
			}
			if r := do(t, h, http.MethodGet, rulesPath+"/"+uid, nil, ""); r.status != http.StatusNotFound {
				t.Fatalf("GET after delete: %d, want 404", r.status)
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_links"); n != 0 {
				t.Fatalf("%d link rows after delete, want 0", n)
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_versions"); n != 2 {
				t.Fatalf("%d versions after delete, want 2 (kept)", n)
			}
			if s := storetest.QueryString(t, e.db.SuperURL, "SELECT (deleted_at IS NOT NULL)::text || '/' || etag FROM alert_rules WHERE uid = $1", uid); s != "true/3" {
				t.Fatalf("deleted/etag %s, want true/3", s)
			}
			audit := storetest.QueryRows(t, e.db.SuperURL, `SELECT action, resource_kind, resource_id, actor_kind, coalesce(request_id, 'NULL'), coalesce(diff::text, 'NULL')
				FROM audit_events WHERE resource_kind = 'alert_rule' ORDER BY at`)
			if len(audit) != 3 || audit[0][0] != "alert_rule.create" || audit[1][0] != "alert_rule.update" || audit[2][0] != "alert_rule.delete" {
				t.Fatalf("audit %v", audit)
			}
			for _, a := range audit {
				if a[2] != uid || a[3] != "local" {
					t.Fatalf("audit row %v, want resource %s by local", a, uid)
				}
			}
			if !strings.Contains(audit[0][5], `"op": "add"`) && !strings.Contains(audit[0][5], `"op":"add"`) {
				t.Fatalf("create diff %s, want an add of the spec", audit[0][5])
			}
			var patch []map[string]any
			if err := json.Unmarshal([]byte(audit[1][5]), &patch); err != nil || len(patch) != 1 || patch[0]["op"] != "replace" || patch[0]["path"] != "/title" || patch[0]["value"] != "Renamed" {
				t.Fatalf("update diff %s, want one replace of /title", audit[1][5])
			}
		})
	}
}

func TestRuleStoreNotify(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			l := e.listen(t)
			uid := uidOf(create(t, h, specMap(t, nil)))
			want := e.org.String() + ":" + e.ruleID(t, uid)
			if p := l.Next(t, 5*time.Second); p != want {
				t.Fatalf("create NOTIFY %q, want %q", p, want)
			}
			changed := envelope(specMap(t, func(m map[string]any) { m["severity"] = "SEV1" }))
			if r := do(t, h, http.MethodPut, rulesPath+"/"+uid, changed, `"1"`); r.status != http.StatusOK {
				t.Fatalf("PUT: %d", r.status)
			}
			if p := l.Next(t, 5*time.Second); p != want {
				t.Fatalf("save NOTIFY %q, want %q", p, want)
			}
			if r := do(t, h, http.MethodPut, rulesPath+"/"+uid, changed, `"1"`); r.status != http.StatusConflict {
				t.Fatalf("stale PUT: %d", r.status)
			}
			if r := do(t, h, http.MethodPut, rulesPath+"/"+uid, changed, `"2"`); r.status != http.StatusOK || r.body["changed"] != false {
				t.Fatalf("unchanged PUT: %d %s", r.status, r.raw)
			}
			if p := l.Next(t, 500*time.Millisecond); p != "" {
				t.Fatalf("NOTIFY %q after a 409 and an unchanged save, want none", p)
			}
			if r := do(t, h, http.MethodDelete, rulesPath+"/"+uid, nil, `"2"`); r.status != http.StatusNoContent {
				t.Fatalf("DELETE: %d", r.status)
			}
			if p := l.Next(t, 5*time.Second); p != want {
				t.Fatalf("delete NOTIFY %q, want %q", p, want)
			}
			if p := l.Next(t, 300*time.Millisecond); p != "" {
				t.Fatalf("extra NOTIFY %q", p)
			}
		})
	}
}

// listUIDs pages through GET /alerting/rules?<query> with limit and returns the uids per page.
func listPages(t *testing.T, h http.Handler, query string) [][]string {
	t.Helper()
	var pages [][]string
	cursor := ""
	for range 20 {
		q := query
		if cursor != "" {
			q += "&cursor=" + cursor
		}
		r := do(t, h, http.MethodGet, rulesPath+"?"+q, nil, "")
		if r.status != http.StatusOK {
			t.Fatalf("list ?%s: %d %s", q, r.status, r.raw)
		}
		items, _ := r.body["items"].([]any)
		var page []string
		for _, it := range items {
			page = append(page, it.(map[string]any)["uid"].(string))
		}
		pages = append(pages, page)
		next, _ := r.body["nextCursor"].(string)
		if next == "" {
			return pages
		}
		cursor = next
	}
	t.Fatal("more than 20 pages")
	return nil
}

func TestRuleStoreList(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			var standalone, linked []string
			for i := range 2 {
				standalone = append(standalone, uidOf(create(t, h, specMap(t, func(m map[string]any) {
					m["title"] = "Standalone " + strconv.Itoa(i)
					m["queries"] = []any{map[string]any{"ref": "A", "lang": "promql", "text": "up{job=\"s\"}"}}
					m["condition"] = map[string]any{"type": "threshold", "ref": "A", "op": "below", "value": 1}
					m["labels"] = map[string]string{"team": "core-" + strconv.Itoa(i)}
				}))))
			}
			for i := range 3 {
				board := "board-x"
				if i == 2 {
					board = "board-y"
				}
				linked = append(linked, uidOf(create(t, h, specMap(t, func(m map[string]any) {
					m["title"] = "Linked " + strconv.Itoa(i)
					m["links"] = []any{map[string]any{"board": board, "panel": "p-1", "refs": []string{"C"}, "origin": true,
						"source": map[string]any{"boardVersion": 1, "queryHash": "sha256:" + strings.Repeat("3", 64)}}}
				}))))
			}
			r := do(t, h, http.MethodGet, rulesPath, nil, "")
			facets, _ := r.body["facets"].(map[string]any)
			if facets["linked"] != float64(3) || facets["standalone"] != float64(2) {
				t.Fatalf("facets %v, want linked 3 standalone 2", facets)
			}
			sorted := func(xs []string) []string { ys := slices.Clone(xs); slices.Sort(ys); return ys }
			flat := func(pages [][]string) []string { return sorted(slices.Concat(pages...)) }
			if got := flat(listPages(t, h, "link=standalone")); !slices.Equal(got, sorted(standalone)) {
				t.Fatalf("link=standalone %v, want %v", got, standalone)
			}
			if got := flat(listPages(t, h, "link=linked")); !slices.Equal(got, sorted(linked)) {
				t.Fatalf("link=linked %v, want %v", got, linked)
			}
			if r := do(t, h, http.MethodGet, rulesPath+"?link=bogus", nil, ""); r.status != http.StatusBadRequest || !slices.Equal(fieldsOf(r), []string{"/link rules.link.invalid"}) {
				t.Fatalf("link=bogus: %d %v", r.status, fieldsOf(r))
			}
			// A board filter needs a live board with the uid (#529): board-x is made live here.
			e.liveBoard(t, e.org, "board-x", "Board X")
			if got := flat(listPages(t, h, "board=board-x")); !slices.Equal(got, sorted(linked[:2])) {
				t.Fatalf("board=board-x %v, want %v", got, linked[:2])
			}
			r = do(t, h, http.MethodGet, rulesPath+"?board=board-x", nil, "")
			facets, _ = r.body["facets"].(map[string]any)
			if facets["linked"] != float64(2) || facets["standalone"] != float64(0) {
				t.Fatalf("board=board-x facets %v", facets)
			}
			if got := flat(listPages(t, h, "q=HTTP_requests_total")); !slices.Equal(got, sorted(linked)) {
				t.Fatalf("q by query text %v, want %v", got, linked)
			}
			if got := flat(listPages(t, h, "q=core-1")); !slices.Equal(got, []string{standalone[1]}) {
				t.Fatalf("q by label value %v, want [%s]", got, standalone[1])
			}
			if got := flat(listPages(t, h, "q=standalone%201")); !slices.Equal(got, []string{standalone[1]}) {
				t.Fatalf("q by title %v", got)
			}
			pages := listPages(t, h, "limit=2")
			if len(pages) != 3 || len(pages[0]) != 2 || len(pages[1]) != 2 || len(pages[2]) != 1 {
				t.Fatalf("limit=2 pages %v, want 2+2+1", pages)
			}
			if got := flat(pages); !slices.Equal(got, sorted(slices.Concat(standalone, linked))) {
				t.Fatalf("pages %v", pages)
			}
			// Five more rules whose head versions share one created_at (set by the owner).
			var same []string
			for i := range 5 {
				same = append(same, uidOf(create(t, h, specMap(t, func(m map[string]any) { m["title"] = "Same " + strconv.Itoa(i) }))))
			}
			storetest.OrgExec(t, e.db.OwnerURL, e.org, `UPDATE alert_rule_versions v SET created_at = '2030-01-01T00:00:00Z'
				FROM alert_rules r WHERE r.org_id = v.org_id AND r.id = v.rule_id AND r.uid = ANY($1)`, same)
			pages = listPages(t, h, "limit=2&q=same")
			if len(pages) != 3 {
				t.Fatalf("equal-timestamp pages %v, want 3", pages)
			}
			all := slices.Concat(pages...)
			if !slices.Equal(all, sorted(same)) {
				t.Fatalf("equal-timestamp order %v, want uid ascending %v", all, sorted(same))
			}
			// The newest-first order puts the 2030 heads before the rest.
			first := listPages(t, h, "limit=200")[0]
			if !slices.Equal(first[:5], sorted(same)) {
				t.Fatalf("first five %v, want %v", first[:5], sorted(same))
			}
		})
	}
}

// itest:rule-list-filters (TestRuleListState, ALR-102, #576 §4.6): seven rules, one per rule
// state. Each list item carries its state (paused, else the worst instance state firing > error >
// nodata > pending > resolved, else normal), the non-normal instance counts and its last
// evaluation; each of the eight state filters returns exactly its rule, and the facets ignore it. A rule
// whose last evaluation found no data is nodata before it is pending, resolved or normal, but not one that looks for that (T16-003).
func TestRuleListState(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			// rule state → the instance states it has.
			fixture := map[string][]string{
				core.StateNormal:   {"normal"},
				core.StatePending:  {"pending", "resolved", "normal"},
				core.StateFiring:   {"firing", "error", "pending", "firing"},
				core.StateResolved: {"resolved"},
				core.StateNoData:   {"nodata", "pending"},
				core.StateError:    {"error", "nodata"},
				core.StatePaused:   {"firing"},
				core.StateNoLines:  {"resolved"},
			}
			uids := map[string]string{}
			for _, st := range core.RuleStates {
				uid := uidOf(create(t, h, specMap(t, func(m map[string]any) { m["title"] = "state " + st })))
				uids[st] = uid
				for i, is := range fixture[st] {
					storetest.Exec(t, e.db.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
						fencing, eval_state, history_since) SELECT org_id, id, int8send($2), '{}', '{}', $3, now(), 1, '{}', now() FROM alert_rules WHERE uid = $1`,
						uid, int64(i+1), is)
				}
			}
			etag := storetest.QueryString(t, e.db.SuperURL, "SELECT etag::text FROM alert_rules WHERE uid = $1", uids[core.StatePaused])
			if r := do(t, h, http.MethodPost, rulesPath+"/"+uids[core.StatePaused]+"/pause", nil, `"`+etag+`"`); r.status != http.StatusOK {
				t.Fatalf("pause: %d %s", r.status, r.raw)
			}
			evalAt := time.Date(2026, 12, 4, 10, 0, 30, 0, time.UTC)
			storetest.Exec(t, e.db.SuperURL, "UPDATE alert_rules SET last_eval_at = $2, last_eval_status = 'error' WHERE uid = $1", uids[core.StateError], evalAt)
			storetest.Exec(t, e.db.SuperURL, "UPDATE alert_rules SET last_eval_status = 'noLines' WHERE uid = $1", uids[core.StateNoLines])
			r := do(t, h, http.MethodGet, rulesPath+"?limit=200", nil, "")
			if r.status != http.StatusOK {
				t.Fatalf("list: %d %s", r.status, r.raw)
			}
			items, _ := r.body["items"].([]any)
			if len(items) != 8 {
				t.Fatalf("%d rules, want 8", len(items))
			}
			for _, x := range items {
				it := x.(map[string]any)
				title := it["title"].(string)
				want := strings.TrimPrefix(title, "state ")
				// The mark that a write of the rule asks for (#883): the paused one's isn't its version.
				if one := do(t, h, http.MethodGet, rulesPath+"/"+uids[want], nil, ""); it["etag"] == nil || it["etag"] != one.body["etag"] {
					t.Errorf("%s: etag %v in the list, %v of the rule", title, it["etag"], one.body["etag"])
				}
				if it["state"] != want {
					t.Errorf("%s: state %v, want %s", title, it["state"], want)
				}
				counts, _ := it["counts"].(map[string]any)
				exp := map[string]float64{}
				for _, is := range fixture[want] {
					if is != core.StateNormal {
						exp[is]++
					}
				}
				for _, st := range core.RuleStates {
					if st == core.StateNormal {
						continue
					}
					if got, _ := counts[st].(float64); got != exp[st] {
						t.Errorf("%s: counts[%s] = %v, want %v", title, st, counts[st], exp[st])
					}
				}
				_, hasAt := it["lastEvalAt"]
				if want == core.StateError {
					if it["lastEvalAt"] != float64(evalAt.UnixMilli()) || it["lastEvalStatus"] != "error" {
						t.Errorf("%s: lastEvalAt %v status %v", title, it["lastEvalAt"], it["lastEvalStatus"])
					}
				} else if hasAt {
					t.Errorf("%s: lastEvalAt %v, want none (never evaluated)", title, it["lastEvalAt"])
				}
			}
			for _, st := range core.RuleStates {
				f := do(t, h, http.MethodGet, rulesPath+"?state="+st, nil, "")
				got, _ := f.body["items"].([]any)
				if f.status != http.StatusOK || len(got) != 1 || got[0].(map[string]any)["uid"] != uids[st] {
					t.Errorf("state=%s: %d %v, want only %s", st, f.status, got, uids[st])
				}
				facets, _ := f.body["facets"].(map[string]any)
				if facets["linked"].(float64)+facets["standalone"].(float64) != 8 {
					t.Errorf("state=%s: facets %v, want all 8 rules (the facets ignore state)", st, facets)
				}
			}
			both := do(t, h, http.MethodGet, rulesPath+"?state=firing,paused", nil, "")
			if got, _ := both.body["items"].([]any); len(got) != 2 {
				t.Errorf("state=firing,paused: %d rules, want 2", len(got))
			}
			absent := uidOf(create(t, h, specMap(t, func(m map[string]any) {
				m["title"], m["kind"], m["condition"] = "looks for no data", "absence", map[string]any{"type": "noData", "ref": "A", "over": "5m"}
			})))
			storetest.Exec(t, e.db.SuperURL, "UPDATE alert_rules SET last_eval_at = $1, last_eval_status = 'noData'", evalAt)
			list := do(t, h, http.MethodGet, rulesPath+"?state=nodata", nil, "")
			got := map[any]bool{}
			for _, x := range list.body["items"].([]any) {
				got[x.(map[string]any)["uid"]] = true
			}
			for st, uid := range uids {
				want := slices.Contains([]string{core.StateNormal, core.StatePending, core.StateResolved, core.StateNoData, core.StateNoLines}, st)
				if got[uid] != want {
					t.Errorf("%s, and the last evaluation found no data: listed as nodata %v, want %v", st, got[uid], want)
				}
			}
			if got[absent] {
				t.Error("the rule that looks for no data is listed as nodata")
			}
			one := do(t, h, http.MethodGet, rulesPath+"/"+uids[core.StateNormal], nil, "")
			if one.body["lastEvalStatus"] != "noData" || one.body["lastEvalAt"] != float64(evalAt.UnixMilli()) {
				t.Errorf("the rule's own read: last evaluation %v at %v", one.body["lastEvalStatus"], one.body["lastEvalAt"])
			}
		})
	}
}

// TestRuleVersionOnlyWithInterval (#888 A3d, T11-015): every write stores a rule without a data
// interval at spec version 1 with the canonical bytes and hash it always had, and one with it at
// version 2: create, save, re-sync and import. The answers name the version stored.
func TestRuleVersionOnlyWithInterval(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			versions := func(uid string) string {
				return storetest.QueryString(t, e.db.SuperURL, `SELECT string_agg(v.version || ':' || v.schema_version, ',' ORDER BY v.version)
					FROM alert_rule_versions v JOIN alert_rules r ON r.org_id = v.org_id AND r.id = v.rule_id WHERE r.uid = $1`, uid)
			}
			interval := func(m map[string]any) {
				m["queries"].([]any)[0].(map[string]any)["scrapeMs"] = 60_000
			}
			answered := func(what string, r resp, wantStatus int, wantVersion float64) {
				t.Helper()
				rule := r.body
				if inner, ok := r.body["rule"].(map[string]any); ok {
					rule = inner
				}
				if r.status != wantStatus || rule["schemaVersion"] != wantVersion {
					t.Errorf("%s: %d schemaVersion %v, want %d and %v: %s", what, r.status, rule["schemaVersion"], wantStatus, wantVersion, r.raw)
				}
			}
			plain := specMap(t, func(map[string]any) {})
			r := do(t, h, http.MethodPost, rulesPath, envelope(plain), "")
			answered("create without", r, http.StatusCreated, 1)
			uid, _ := r.body["uid"].(string)
			parsed, err := rulespec.Parse(plain)
			if err != nil {
				t.Fatal(err)
			}
			canon, _ := rulespec.Canonical(parsed)
			hash := rulespec.ContentHash(canon)
			if got := storetest.QueryString(t, e.db.SuperURL, `SELECT encode(v.content_hash, 'hex') FROM alert_rule_versions v
				JOIN alert_rules r ON r.org_id = v.org_id AND r.id = v.rule_id WHERE r.uid = $1`, uid); got != fmt.Sprintf("%x", hash) ||
				got != "f6cdea6de5ef0798bb842f0a87b37b7dfeedde9f05eb7118bf175776aa0875b4" {
				t.Errorf("content hash %s, want the one of version 1", got)
			}
			// Save: with the interval, then without it again.
			answered("save with", do(t, h, http.MethodPut, rulesPath+"/"+uid, envelope(specMap(t, interval)), e.etagOf(t, uid)), http.StatusOK, 2)
			answered("get with", do(t, h, http.MethodGet, rulesPath+"/"+uid, nil, ""), http.StatusOK, 2)
			answered("save without", do(t, h, http.MethodPut, rulesPath+"/"+uid, envelope(plain), e.etagOf(t, uid)), http.StatusOK, 1)
			for n, v := range map[int]float64{1: 1, 2: 2, 3: 1} {
				answered("version "+strconv.Itoa(n), do(t, h, http.MethodGet, rulesPath+"/"+uid+"/versions/"+strconv.Itoa(n), nil, ""), http.StatusOK, v)
			}
			if got := versions(uid); got != "1:1,2:2,3:1" {
				t.Errorf("stored versions %s, want 1:1,2:2,3:1", got)
			}
			// Create with it.
			if got := versions(e.createRule(t, e.org, specMap(t, interval))); got != "1:2" {
				t.Errorf("a rule created with an interval is stored at %s, want 1:2", got)
			}
			// Re-sync keeps the interval, and with it version 2.
			b := e.boardAt(t, e.org, 42)
			linked := e.linkedRule(t, b, interval)
			e.saveBoard(t, b, boardJSON(t, "Checkout 43", []any{panelJSON("p-1", "rate(x[1m])")}, nil))
			r = do(t, h, http.MethodPost, linkPath(linked, b, "p-1", "/resync"), nil, e.etagOf(t, linked))
			answered("re-sync", r, http.StatusOK, 2)
			if !bytes.Contains(r.raw, []byte(`"scrapeMs":60000`)) || versions(linked) != "1:2,2:2" {
				t.Errorf("re-sync: %s at %s, want scrapeMs kept at 1:2,2:2", r.raw, versions(linked))
			}
			// Export and import: a document with it into a new rule and over the plain one.
			for uid, want := range map[string]string{"imported": "1:2", uid: "1:1,2:2,3:1,4:2"} {
				body := []byte(yamlDoc(t, uid, "root", specMap(t, interval)))
				dry, err := e.svc.ImportRules(itestCtx(t), e.rc(e.org), body, core.RuleImportRequest{DryRun: true})
				if err != nil || !dry.Committable {
					t.Fatalf("dry run of %s: %+v %v", uid, dry, err)
				}
				if _, err := e.svc.ImportRules(itestCtx(t), e.rc(e.org), body, core.RuleImportRequest{Digest: dry.Digest}); err != nil {
					t.Fatalf("import of %s: %v", uid, err)
				}
				if got := versions(uid); got != want {
					t.Errorf("imported %s is stored at %s, want %s", uid, got, want)
				}
				if doc := e.headDoc(t, uid); !strings.Contains(doc, "scrapeMs: 60000") {
					t.Errorf("export of %s lacks the interval:\n%s", uid, doc)
				}
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, `SELECT count(*) FROM alert_rule_versions
				WHERE (schema_version = 2) <> (jsonb_path_exists(spec, '$.queries[*].scrapeMs'))`); n != 0 {
				t.Errorf("%d versions are not at the version of their fields", n)
			}
		})
	}
}
