//go:build itest

package overlays_test

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/overlays"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The board overlay itests (#526 §5): PostgreSQL 15 and 16 as pulsus_app, the rule and board
// services, the redaction loader and the overlay service behind the gateway on a fixed clock.

func itestCtx(t testing.TB) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// base is 10:10 UTC tomorrow: inside the leaves the maintenance created from the real date.
var base = func() time.Time {
	y, m, d := time.Now().UTC().Date()
	return time.Date(y, m, d+1, 10, 10, 0, 0, time.UTC)
}()

// oenv is one migrated database with the overlay service behind the gateway.
type oenv struct {
	tdb    *storetest.TestDB
	db     *store.Db
	org    core.OrgID
	rules  *rules.Service
	boards *boards.Service
	hidden map[uuid.UUID]bool
	// seen is every rule the read filter was asked about, in order.
	seen []uuid.UUID
}

func newOEnv(t *testing.T, c storetest.Cluster) *oenv {
	t.Helper()
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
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
	return &oenv{tdb: tdb, db: db, org: st.BootstrapOrg, rules: rules.New(db, nil), boards: boards.New(db, nil), hidden: map[uuid.UUID]bool{}}
}

// handler is the gateway over a fresh overlay service; scope, when set, is every request's scope.
func (e *oenv) handler(t *testing.T, scope *core.DataScope) http.Handler {
	t.Helper()
	pol, err := redact.NewLoader(redact.LoaderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	filter := func(_ context.Context, _ *core.RequestCtx, rules []core.RuleAuthzRef) ([]uuid.UUID, error) {
		out := make([]uuid.UUID, 0, len(rules))
		for _, r := range rules {
			e.seen = append(e.seen, r.ID)
			if !e.hidden[r.ID] {
				out = append(out, r.ID)
			}
		}
		return out, nil
	}
	svc := overlays.New(e.db, pol, filter)
	now := func() time.Time { return base }
	overlays.SetNow(svc, now)
	d := gateway.Deps{AlertOverlays: svc, Org: e.org, Now: now, Bootstrap: e.db.BootstrapView}
	if scope != nil {
		s := *scope
		d.Scope = func(core.Principal) core.DataScope { return s }
	}
	return gateway.New(d)
}

func (e *oenv) rc() *core.RequestCtx {
	return &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-overlays", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
}

// board creates a live board with the given panels and returns its uid.
func (e *oenv) board(t *testing.T, panels ...string) string {
	t.Helper()
	ps := make([]any, 0, len(panels))
	for i, p := range panels {
		ps = append(ps, map[string]any{"id": p, "title": "Panel " + p, "grid": map[string]int{"x": 0, "y": i * 8, "w": 6, "h": 8},
			"query": map[string]string{"lang": "promql", "text": "rate(x[5m])"}, "vis": map[string]string{"kind": "line"}})
	}
	b, _ := json.Marshal(map[string]any{"title": "Checkout", "sections": []any{}, "panels": ps})
	bd, err := e.boards.CreateBoard(itestCtx(t), e.rc(), b)
	if err != nil {
		t.Fatal(err)
	}
	return bd.UID
}

const queryHash = "sha256:7963f53dd069e91c26e85fa0a3de478e2ecf40df3ae2a58261078675437c796a"

// rule creates a threshold rule linked to the board's panels and returns its id and uid.
func (e *oenv) rule(t *testing.T, title, board string, panels ...string) (uuid.UUID, string) {
	t.Helper()
	op, v, ref := "above", 1.5, "A"
	s := rulespec.Rule{Title: title, OwnerTeam: "team", Kind: "threshold",
		Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: "up"}},
		Condition: rulespec.Condition{Type: "threshold", Ref: &ref, Op: &op, Value: &v},
		Interval:  "1m", For: "5m", Severity: "SEV2"}
	for i, p := range panels {
		s.Links = append(s.Links, rulespec.Link{Board: board, Panel: p, Refs: []string{"A"}, Origin: i == 0,
			Source: rulespec.LinkSource{BoardVersion: 1, QueryHash: queryHash}})
	}
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	r, err := e.rules.CreateRule(itestCtx(t), e.rc(), b)
	if err != nil {
		t.Fatalf("create rule: %v", err)
	}
	id := uuid.MustParse(storetest.OpenSession(t, e.tdb.SuperURL).String("SELECT id::text FROM alert_rules WHERE uid = $1", r.UID))
	return id, r.UID
}

// instance writes a live instance of rule.
func (e *oenv) instance(t *testing.T, rule uuid.UUID, n int, state string, flags int, since time.Time) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
		flags, fencing, eval_state, history_since)
		SELECT org_id, id, int8send($2::bigint), '{}', '{}', $3, $4, $5, 1, '{}'::jsonb, $4 FROM alert_rules WHERE id = $1`,
		rule, n, state, since, flags)
}

// flips writes n firing spans of one instance of rule: an onset every 6 s from start, each resolved
// 3 s later.
func (e *oenv) flips(t *testing.T, rule uuid.UUID, start time.Time, n int) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind,
		from_state, to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
		SELECT r.org_id, 13, $2::timestamptz + make_interval(secs => g * 6 + o * 3), gen_random_uuid(), r.id, r.head_version,
		  int8send(1::bigint), 'state', CASE o WHEN 0 THEN 'normal' ELSE 'firing' END, CASE o WHEN 0 THEN 'firing' ELSE 'normal' END,
		  $2, 0, 0, 'SEV2', (SELECT b.id FROM tenant_bindings b LIMIT 1), '{}', 1, 'ok'
		FROM alert_rules r, generate_series(0, $3::int - 1) g, generate_series(0, 1) o WHERE r.id = $1`, rule, start, n)
}

// oresp is one answer of the gateway.
type oresp struct {
	status int
	header http.Header
	raw    []byte
	body   map[string]any
}

func (r oresp) rules() []map[string]any {
	xs, _ := r.body["rules"].([]any)
	out := make([]map[string]any, 0, len(xs))
	for _, x := range xs {
		m, _ := x.(map[string]any)
		out = append(out, m)
	}
	return out
}

func (r oresp) rule(uid string) map[string]any {
	for _, x := range r.rules() {
		if x["uid"] == uid {
			return x
		}
	}
	return nil
}

func (r oresp) reason() string {
	e, _ := r.body["error"].(map[string]any)
	h, _ := e["hint"].(map[string]any)
	s, _ := h["reason"].(string)
	return s
}

func ms(t time.Time) string { return strconv.FormatInt(t.UnixMilli(), 10) }

func overlaysPath(board string, from, to time.Time) string {
	return "/api/dash/v1/alerting/boards/" + board + "/overlays?from=" + ms(from) + "&to=" + ms(to)
}

func get(t *testing.T, h http.Handler, path string, hdr ...string) oresp {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	out := oresp{status: rec.Code, header: rec.Header(), raw: rec.Body.Bytes()}
	if len(out.raw) > 0 {
		_ = json.Unmarshal(out.raw, &out.body)
	}
	return out
}

// TestBoardOverlaysRead (itest:board-overlays-read): 20 linked rules of 300 spans each, one
// hidden, answer in one call within the budget: every readable rule once with at most 200 spans
// and truncated, the hidden one nowhere.
func TestBoardOverlaysRead(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newOEnv(t, c)
			b := e.board(t, "p-1")
			from := base.Add(-time.Hour)
			var hiddenUID string
			for i := range 20 {
				id, uid := e.rule(t, fmt.Sprintf("Rule %02d", i), b, "p-1")
				e.flips(t, id, from, 300)
				e.instance(t, id, 1, "normal", 0, from.Add(300*6*time.Second))
				if i == 7 {
					e.hidden[id], hiddenUID = true, uid
				}
			}
			h := e.handler(t, nil)
			// The server's time: the handler alone, never the test's decoding of the body.
			best := time.Hour
			for range 5 {
				req := httptest.NewRequest(http.MethodGet, overlaysPath(b, from, base), nil)
				rec := httptest.NewRecorder()
				start := time.Now()
				h.ServeHTTP(rec, req)
				best = min(best, time.Since(start))
				if rec.Code != http.StatusOK {
					t.Fatalf("overlays: %d %s", rec.Code, rec.Body.Bytes())
				}
			}
			r := get(t, h, overlaysPath(b, from, base))
			if got := r.rules(); len(got) != 19 {
				t.Fatalf("%d rules, want 19", len(got))
			}
			if r.rule(hiddenUID) != nil || strings.Contains(string(r.raw), hiddenUID) {
				t.Errorf("the hidden rule %s is in the body", hiddenUID)
			}
			uids := make([]string, 0, 19)
			for _, x := range r.rules() {
				uids = append(uids, x["uid"].(string))
				spans, _ := x["spans"].([]any)
				if len(spans) > overlays.MaxSpans || x["truncated"] != true || x["problem"] != "unknown" {
					t.Errorf("rule %v: %d spans, truncated %v, problem %v", x["uid"], len(spans), x["truncated"], x["problem"])
				}
			}
			if !slices.IsSorted(uids) {
				t.Errorf("rules %v are not in uid order", uids)
			}
			if budget := 50 * time.Millisecond * timeFactor; best > budget {
				t.Errorf("best read %v, over the budget %v", best, budget)
			}
			t.Logf("best read %v", best)
		})
	}
}

// TestBoardOverlaysLinks (ALR-092, T16-035): permission filtering per batch, every panel of a
// readable rule, every threshold rule, link state, and the links and boards that show nothing.
func TestBoardOverlaysLinks(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newOEnv(t, c)
			b := e.board(t, "p-1", "p-2", "p-3")
			from := base.Add(-time.Hour)
			// A hidden rule with 250 links ordered before a readable firing rule's.
			x, xu := e.rule(t, "First", b, "p-1")
			y, yu := e.rule(t, "Second", b, "p-1")
			hid, readable, readableUID := x, y, yu
			if y.String() < x.String() {
				hid, readable, readableUID = y, x, xu
			}
			e.hidden[hid] = true
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rule_links (org_id, rule_id, board_uid, panel_id, refs, origin, source_board_version,
				source_query_hash, rule_query_hash)
				SELECT org_id, id, $2, 'h-' || lpad(g::text, 3, '0'), '{A}', false, 1, sha256('x'::bytea), sha256('x'::bytea)
				FROM alert_rules, generate_series(0, 248) g WHERE id = $1`, hid, b)
			e.instance(t, readable, 1, "firing", 0, from.Add(10*time.Minute))
			_, three := e.rule(t, "Three panels", b, "p-1", "p-2", "p-3")
			var nine []string
			for i := range 9 {
				_, u := e.rule(t, fmt.Sprintf("Threshold %d", i), b, "p-2")
				nine = append(nine, u)
			}
			unl, unlUID := e.rule(t, "Unlinked", b, "p-1")
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_rule_links SET link_state = 'unlinked', unlinked_reason = 'panelRemoved', drift = NULL, panel_query_hash = NULL, checked_at = now()
				WHERE rule_id = $1`, unl)
			_, delUID := e.rule(t, "Deleted", b, "p-1")
			etag := storetest.OpenSession(t, e.tdb.SuperURL).String("SELECT etag::text FROM alert_rules WHERE uid = $1", delUID)
			n, _ := strconv.ParseInt(etag, 10, 64)
			if err := e.rules.DeleteRule(itestCtx(t), e.rc(), delUID, n); err != nil {
				t.Fatal(err)
			}
			dr, drUID := e.rule(t, "Drifted", b, "p-3")
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_rule_links SET link_state = 'drifted', drift = 'panel', unlinked_reason = NULL, panel_query_hash = sha256('p'::bytea),
				checked_at = now() WHERE rule_id = $1`, dr)

			h := e.handler(t, nil)
			r := get(t, h, overlaysPath(b, from, base))
			if r.status != http.StatusOK {
				t.Fatalf("overlays: %d %s", r.status, r.raw)
			}
			if got := len(r.rules()); got != 12 {
				t.Errorf("%d rules, want 12 (readable, three panels, nine, drifted)", got)
			}
			rd := r.rule(readableUID)
			if rd == nil {
				t.Fatalf("the readable rule after 250 hidden links is absent: %s", r.raw)
			}
			counts, _ := rd["counts"].(map[string]any)
			if rd["state"] != "firing" || counts["firing"] != float64(1) || counts["total"] != float64(1) {
				t.Errorf("readable rule state %v counts %v, want firing 1 of 1", rd["state"], counts)
			}
			if ps, _ := r.rule(three)["panels"].([]any); len(ps) != 3 {
				t.Errorf("three-panel rule: %d panels, want 3", len(ps))
			}
			for _, u := range nine {
				if r.rule(u) == nil {
					t.Errorf("threshold rule %s absent", u)
				}
			}
			for _, u := range []string{unlUID, delUID} {
				if r.rule(u) != nil {
					t.Errorf("rule %s is shown", u)
				}
			}
			ps, _ := r.rule(drUID)["panels"].([]any)
			if len(ps) != 1 {
				t.Fatalf("drifted rule panels %v", ps)
			}
			link, _ := ps[0].(map[string]any)["link"].(map[string]any)
			if link["state"] != "drifted" || link["drift"] != "panel" {
				t.Errorf("drifted link %v, want drifted · panel", link)
			}
			for _, x := range r.rules() {
				if x["condition"] == nil || x["for"] != "5m" || x["severity"] != "SEV2" || x["kind"] != "threshold" {
					t.Errorf("rule %v head fields: condition %v for %v severity %v kind %v", x["uid"], x["condition"], x["for"], x["severity"], x["kind"])
				}
				if refs, _ := x["queryRefs"].([]any); len(refs) != 1 || refs[0] != "A" {
					t.Errorf("rule %v queryRefs %v", x["uid"], x["queryRefs"])
				}
			}
			if r := get(t, h, overlaysPath("nope", from, base)); r.status != http.StatusNotFound {
				t.Errorf("unknown board: %d, want 404", r.status)
			}
		})
	}
}

// TestBoardOverlaysFailClosed (T16-035, T16-019): the ETag is computed after the scope, the rule
// filter and the redaction made the body, so a narrower view never answers 304, and a policy that
// fails answers 503.
func TestBoardOverlaysFailClosed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newOEnv(t, c)
			b := e.board(t, "p-1")
			_, uid := e.rule(t, "Checkout 10.1.2.3 p99", b, "p-1")
			from := base.Add(-time.Hour)
			h := e.handler(t, nil)
			first := get(t, h, overlaysPath(b, from, base))
			tag := first.header.Get("ETag")
			if first.status != http.StatusOK || tag == "" || first.rule(uid) == nil {
				t.Fatalf("first read: %d %q %s", first.status, tag, first.raw)
			}
			if r := get(t, h, overlaysPath(b, from, base), "If-None-Match", tag); r.status != http.StatusNotModified {
				t.Fatalf("same read with its tag: %d, want 304", r.status)
			}
			restricted := core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"team": {"a"}}})
			r := get(t, e.handler(t, &restricted), overlaysPath(b, from, base), "If-None-Match", tag)
			if r.status != http.StatusOK || len(r.rules()) != 0 || r.header.Get("ETag") == tag {
				t.Errorf("restricted scope: %d %s etag %q, want 200 without rules and another tag", r.status, r.raw, r.header.Get("ETag"))
			}
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind)
				SELECT bootstrap_org_id, 1, 1, $1::jsonb, now(), 'local' FROM install_state
				ON CONFLICT (org_id) DO UPDATE SET version = redaction_policies.version + 1, doc = EXCLUDED.doc, updated_at = now()`,
				`{"schemaVersion":1,"detectors":{"phone":true,"ip":true},"protectedKeys":[],"rules":[]}`)
			r = get(t, h, overlaysPath(b, from, base), "If-None-Match", tag)
			title, _ := r.rule(uid)["title"].(string)
			if r.status != http.StatusOK || strings.Contains(title, "10.1.2.3") || !strings.Contains(title, redact.MaskIP) {
				t.Errorf("stricter mask: %d title %q, want 200 with the address masked", r.status, title)
			}
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE redaction_policies SET version = version + 1, doc = '{"schemaVersion":99}'::jsonb`)
			r = get(t, h, overlaysPath(b, from, base), "If-None-Match", tag)
			if r.status != http.StatusServiceUnavailable || r.reason() != core.ReasonRedactionFailed {
				t.Errorf("broken policy: %d %s, want 503 redaction_policy_failed", r.status, r.raw)
			}
		})
	}
}

// The Explore overlay itests (#647 §5; ALR-040, T16-032, T16-035): the read by query hash on the
// window [base − 1 h, base) of the fixed clock, on the seeded binding "default".

// explorePromQL is the acceptance rule's query, the one Explore shows.
const explorePromQL = `sum(rate(http_requests_total{job="checkout",code=~"5.."}[5m])) / sum(rate(http_requests_total{job="checkout"}[5m]))`

// exploreHashes is the client's exploreHashes(lang, text): the text hashed as each ref A–D.
func exploreHashes(t testing.TB, lang, text string) []string {
	t.Helper()
	out := make([]string, 0, 4)
	for _, ref := range []string{"A", "B", "C", "D"} {
		h, err := alertlinks.QueryHash([]alertlinks.Query{{Ref: ref, Lang: lang, Text: text}}, []string{ref})
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, h)
	}
	return out
}

func explorePath(tenant string, hashes []string, from, to time.Time) string {
	var b strings.Builder
	b.WriteString("/api/dash/v1/alerting/explore/overlays?tenant=" + url.QueryEscape(tenant))
	for _, h := range hashes {
		b.WriteString("&hash=" + url.QueryEscape(h))
	}
	b.WriteString("&from=" + ms(from) + "&to=" + ms(to))
	return b.String()
}

// exploreRule creates an unlinked threshold rule (above 0.05, SEV2, for 5m) over qs, its condition
// on ref, with tenant ("" none); returns its id and uid.
func (e *oenv) exploreRule(t testing.TB, title, tenant, ref string, qs ...rulespec.Query) (uuid.UUID, string) {
	t.Helper()
	op, v := "above", 0.05
	s := rulespec.Rule{Title: title, OwnerTeam: "team", Kind: "threshold", Queries: qs,
		Condition: rulespec.Condition{Type: "threshold", Ref: &ref, Op: &op, Value: &v},
		Interval:  "1m", For: "5m", Severity: "SEV2"}
	if tenant != "" {
		s.Tenant = &tenant
	}
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	r, err := e.rules.CreateRule(itestCtx(t), e.rc(), b)
	if err != nil {
		t.Fatalf("create rule: %v", err)
	}
	id := uuid.MustParse(storetest.OpenSession(t, e.tdb.SuperURL).String("SELECT id::text FROM alert_rules WHERE uid = $1", r.UID))
	return id, r.UID
}

func promA(text string) rulespec.Query { return rulespec.Query{Ref: "A", Lang: "promql", Text: text} }

// transition writes one state row of rule's instance 1 at at.
func (e *oenv) transition(t testing.TB, rule uuid.UUID, at time.Time, from, to string) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind,
		from_state, to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
		SELECT r.org_id, 13, $2, gen_random_uuid(), r.id, r.head_version, int8send(1::bigint), 'state', $3, $4, $2, 0, 0, 'SEV2',
		  (SELECT b.id FROM tenant_bindings b ORDER BY b.slug LIMIT 1), '{}', 1, 'ok'
		FROM alert_rules r WHERE r.id = $1`, rule, at, from, to)
}

// fired writes one firing span of rule's instance 1 from from to to.
func (e *oenv) fired(t testing.TB, rule uuid.UUID, from, to time.Time) {
	t.Helper()
	e.transition(t, rule, from, "normal", "firing")
	e.transition(t, rule, to, "firing", "resolved")
}

// binding adds a tenant binding slug to the organisation.
func (e *oenv) binding(t testing.TB, slug string) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO tenant_bindings (org_id, id, slug, datasource_url)
		SELECT bootstrap_org_id, gen_random_uuid(), $1, 'http://localhost:9' FROM install_state`, slug)
}

func (r oresp) uids() []string {
	out := []string{}
	for _, x := range r.rules() {
		out = append(out, x["uid"].(string))
	}
	return out
}

// spanTimes is a rule's spans as (state, from, to) with to −1 when open.
func spanTimes(rule map[string]any) [][3]any {
	xs, _ := rule["spans"].([]any)
	out := make([][3]any, 0, len(xs))
	for _, x := range xs {
		m, _ := x.(map[string]any)
		to := float64(-1)
		if v, ok := m["to"].(float64); ok {
			to = v
		}
		out = append(out, [3]any{m["state"], m["from"], to})
	}
	return out
}

// markTimes is a rule's marks of kind, in order.
func markTimes(rule map[string]any, kind string) []float64 {
	xs, _ := rule["marks"].([]any)
	out := []float64{}
	for _, x := range xs {
		m, _ := x.(map[string]any)
		if m["kind"] == kind {
			out = append(out, m["at"].(float64))
		}
	}
	return out
}

func msf(t time.Time) float64 { return float64(t.UnixMilli()) }

// TestExploreOverlaysAcceptance (itest:explore-overlays-read; ALR-040's acceptance): the
// checkout error rate rule fired twice in the window; Explore showing its query reads it once with
// the synthetic explore panel, both firing spans and their marks, a tag, and 304 with the tag.
func TestExploreOverlaysAcceptance(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newOEnv(t, c)
			from := base.Add(-time.Hour)
			id, uid := e.exploreRule(t, "checkout error rate", "", "A", promA(explorePromQL))
			at := func(m int) time.Time { return from.Add(time.Duration(m) * time.Minute) }
			e.fired(t, id, at(10), at(20))
			e.fired(t, id, at(35), at(45))
			e.instance(t, id, 1, "normal", 0, at(45))
			h := e.handler(t, nil)
			path := explorePath("default", exploreHashes(t, "promql", explorePromQL), from, base)
			r := get(t, h, path)
			if r.status != http.StatusOK {
				t.Fatalf("explore overlays: %d %s", r.status, r.raw)
			}
			if got := r.uids(); !slices.Equal(got, []string{uid}) {
				t.Fatalf("rules %v, want [%s]", got, uid)
			}
			if r.body["tenant"] != "default" || r.body["from"] != msf(from) || r.body["to"] != msf(base) {
				t.Errorf("head %v %v %v", r.body["tenant"], r.body["from"], r.body["to"])
			}
			x := r.rule(uid)
			panels, _ := json.Marshal(x["panels"])
			if string(panels) != `[{"link":{"state":"inSync"},"panel":"explore","refs":["A"]}]` {
				t.Errorf("panels %s", panels)
			}
			want := [][3]any{{"firing", msf(at(10)), msf(at(20))}, {"firing", msf(at(35)), msf(at(45))}}
			if got := spanTimes(x); fmt.Sprint(got) != fmt.Sprint(want) {
				t.Errorf("spans %v, want %v", got, want)
			}
			if got := markTimes(x, "onset"); !slices.Equal(got, []float64{msf(at(10)), msf(at(35))}) {
				t.Errorf("onsets %v", got)
			}
			if got := markTimes(x, "resolved"); !slices.Equal(got, []float64{msf(at(20)), msf(at(45))}) {
				t.Errorf("resolutions %v", got)
			}
			if x["title"] != "checkout error rate" || x["severity"] != "SEV2" || x["for"] != "5m" {
				t.Errorf("head fields %v %v %v", x["title"], x["severity"], x["for"])
			}
			tag := r.header.Get("ETag")
			if !strings.HasPrefix(tag, `W/"`) {
				t.Fatalf("ETag %q", tag)
			}
			if again := get(t, h, path, "If-None-Match", tag); again.status != http.StatusNotModified {
				t.Errorf("same read with its tag: %d, want 304", again.status)
			}
		})
	}
}

// TestExploreOverlaysNoMatch (ALR-040, T16-032): one byte more is another query.
func TestExploreOverlaysNoMatch(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newOEnv(t, c)
			e.exploreRule(t, "checkout error rate", "", "A", promA(explorePromQL))
			r := get(t, e.handler(t, nil), explorePath("default", exploreHashes(t, "promql", explorePromQL+" "), base.Add(-time.Hour), base))
			if r.status != http.StatusOK || len(r.rules()) != 0 || !strings.Contains(string(r.raw), `"rules":[]`) {
				t.Errorf("%d %s, want 200 with rules []", r.status, r.raw)
			}
		})
	}
}

// TestExploreOverlaysEveryMatch (ALR-040, T16-035): every readable match is answered, no cap; the
// last by uid keeps its history and state.
func TestExploreOverlaysEveryMatch(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newOEnv(t, c)
			ids := map[string]uuid.UUID{}
			for i := range 25 {
				id, uid := e.exploreRule(t, fmt.Sprintf("Rule %02d", i+1), "", "A", promA(explorePromQL))
				ids[uid] = id
			}
			uids := slices.Sorted(maps.Keys(ids))
			last := uids[len(uids)-1]
			from := base.Add(-time.Hour)
			to := base.Add(-30 * time.Minute)
			e.fired(t, ids[last], from.Add(10*time.Minute), from.Add(20*time.Minute))
			e.transition(t, ids[last], base.Add(-5*time.Minute), "normal", "firing")
			e.instance(t, ids[last], 1, "firing", 0, base.Add(-5*time.Minute))
			r := get(t, e.handler(t, nil), explorePath("default", exploreHashes(t, "promql", explorePromQL), from, to))
			if r.status != http.StatusOK {
				t.Fatalf("%d %s", r.status, r.raw)
			}
			if got := r.uids(); !slices.Equal(got, uids) {
				t.Fatalf("rules %v, want all 25 in uid order %v", got, uids)
			}
			x := r.rule(last)
			want := [][3]any{{"firing", msf(from.Add(10 * time.Minute)), msf(from.Add(20 * time.Minute))}}
			if got := spanTimes(x); fmt.Sprint(got) != fmt.Sprint(want) {
				t.Errorf("last rule spans %v, want %v", got, want)
			}
			if got := markTimes(x, "onset"); !slices.Equal(got, []float64{msf(from.Add(10 * time.Minute))}) {
				t.Errorf("last rule onsets %v", got)
			}
			if x["state"] != "firing" {
				t.Errorf("last rule state %v, want firing", x["state"])
			}
		})
	}
}

// TestExploreOverlaysConditionRef (ALR-040 as amended): a match on a ref the threshold does not
// compare is answered with its condition's ref and its history, never a query's text.
func TestExploreOverlaysConditionRef(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newOEnv(t, c)
			id, uid := e.exploreRule(t, "ratio", "", "C", promA("sentinel_a_total"),
				rulespec.Query{Ref: "B", Lang: "promql", Text: "sentinel_b_total"},
				rulespec.Query{Ref: "C", Lang: "expression", Text: "A / B"})
			from := base.Add(-time.Hour)
			e.fired(t, id, from.Add(10*time.Minute), from.Add(20*time.Minute))
			r := get(t, e.handler(t, nil), explorePath("default", exploreHashes(t, "promql", "sentinel_a_total"), from, base))
			if r.status != http.StatusOK || r.rule(uid) == nil {
				t.Fatalf("%d %s", r.status, r.raw)
			}
			x := r.rule(uid)
			panels, _ := json.Marshal(x["panels"])
			cond, _ := x["condition"].(map[string]any)
			if string(panels) != `[{"link":{"state":"inSync"},"panel":"explore","refs":["A"]}]` || cond["ref"] != "C" {
				t.Errorf("panels %s condition %v, want the match on A and the condition on C", panels, cond)
			}
			if len(spanTimes(x)) != 1 || len(markTimes(x, "onset")) != 1 {
				t.Errorf("spans %v marks %v", x["spans"], x["marks"])
			}
			for _, bad := range []string{"sentinel_", "A / B"} {
				if strings.Contains(string(r.raw), bad) {
					t.Errorf("the body holds %q: %s", bad, r.raw)
				}
			}
		})
	}
}

// TestExploreOverlaysFilter (T16-035, T16-036): only readable matches, the filter asked about
// matches only; the request's binding decides the tenant (a tenantless rule: the first binding);
// unknown tenants are 404; deleted rules are gone.
func TestExploreOverlaysFilter(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newOEnv(t, c)
			e.binding(t, "zz")
			hid, hidUID := e.exploreRule(t, "hidden", "", "A", promA(explorePromQL))
			e.hidden[hid] = true
			ok, okUID := e.exploreRule(t, "readable", "", "A", promA(explorePromQL))
			other, _ := e.exploreRule(t, "other query", "", "A", promA("up"))
			_, zzUID := e.exploreRule(t, "on zz", "zz", "A", promA(explorePromQL))
			_, delUID := e.exploreRule(t, "deleted", "", "A", promA(explorePromQL))
			etag := storetest.OpenSession(t, e.tdb.SuperURL).String("SELECT etag::text FROM alert_rules WHERE uid = $1", delUID)
			n, _ := strconv.ParseInt(etag, 10, 64)
			if err := e.rules.DeleteRule(itestCtx(t), e.rc(), delUID, n); err != nil {
				t.Fatal(err)
			}
			h := e.handler(t, nil)
			hashes := exploreHashes(t, "promql", explorePromQL)
			from := base.Add(-time.Hour)
			e.seen = nil
			r := get(t, h, explorePath("default", hashes, from, base))
			if r.status != http.StatusOK {
				t.Fatalf("%d %s", r.status, r.raw)
			}
			if got := r.uids(); !slices.Equal(got, []string{okUID}) {
				t.Errorf("on default: %v, want only the readable tenantless rule %s", got, okUID)
			}
			if strings.Contains(string(r.raw), hidUID) {
				t.Errorf("the hidden rule is in the body")
			}
			if !slices.Contains(e.seen, hid) || !slices.Contains(e.seen, ok) || slices.Contains(e.seen, other) || len(e.seen) != 2 {
				t.Errorf("the filter saw %v, want the two matches on default only", e.seen)
			}
			r = get(t, h, explorePath("zz", hashes, from, base))
			if got := r.uids(); r.status != http.StatusOK || !slices.Equal(got, []string{zzUID}) {
				t.Errorf("on zz: %d %v, want only %s (a tenantless rule is the first binding's)", r.status, got, zzUID)
			}
			if r := get(t, h, explorePath("nope", hashes, from, base)); r.status != http.StatusNotFound {
				t.Errorf("unknown tenant: %d, want 404", r.status)
			}
		})
	}
}

// TestExploreOverlaysFailClosed (T16-035, T16-019): the tag comes after the scope, the filter and
// the redaction made the body; a narrower view never answers 304, a broken policy 503.
func TestExploreOverlaysFailClosed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newOEnv(t, c)
			_, uid := e.exploreRule(t, "Checkout 10.1.2.3 p99", "", "A", promA(explorePromQL))
			path := explorePath("default", exploreHashes(t, "promql", explorePromQL), base.Add(-time.Hour), base)
			h := e.handler(t, nil)
			first := get(t, h, path)
			tag := first.header.Get("ETag")
			if first.status != http.StatusOK || tag == "" || first.rule(uid) == nil {
				t.Fatalf("first read: %d %q %s", first.status, tag, first.raw)
			}
			restricted := core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"team": {"a"}}})
			r := get(t, e.handler(t, &restricted), path, "If-None-Match", tag)
			if r.status != http.StatusOK || len(r.rules()) != 0 || r.header.Get("ETag") == tag {
				t.Errorf("restricted scope: %d %s etag %q, want 200 without rules and another tag", r.status, r.raw, r.header.Get("ETag"))
			}
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind)
				SELECT bootstrap_org_id, 1, 1, $1::jsonb, now(), 'local' FROM install_state
				ON CONFLICT (org_id) DO UPDATE SET version = redaction_policies.version + 1, doc = EXCLUDED.doc, updated_at = now()`,
				`{"schemaVersion":1,"detectors":{"phone":true,"ip":true},"protectedKeys":[],"rules":[]}`)
			r = get(t, h, path, "If-None-Match", tag)
			title, _ := r.rule(uid)["title"].(string)
			if r.status != http.StatusOK || strings.Contains(title, "10.1.2.3") || !strings.Contains(title, redact.MaskIP) || r.header.Get("ETag") == tag {
				t.Errorf("stricter mask: %d title %q, want 200 with the address masked and another tag", r.status, title)
			}
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE redaction_policies SET version = version + 1, doc = '{"schemaVersion":99}'::jsonb`)
			r = get(t, h, path, "If-None-Match", tag)
			if r.status != http.StatusServiceUnavailable || r.reason() != core.ReasonRedactionFailed {
				t.Errorf("broken policy: %d %s, want 503 redaction_policy_failed", r.status, r.raw)
			}
		})
	}
}

// quickly is the lower quartile of the times of ten reads, and of up to thirty while it is over budget,
// in 10 s at most, with their median. Other work on the host only adds time (it doubled a median, #827),
// so the quicker reads count; it takes a quarter of them, not one lucky one, to be within the budget.
func quickly(t *testing.T, budget time.Duration, read func() time.Duration) (quartile, median time.Duration) {
	t.Helper()
	var ds []time.Duration
	for start := time.Now(); ; {
		ds = append(ds, read())
		slices.Sort(ds)
		quartile, median = ds[len(ds)/4], ds[len(ds)/2]
		if n := len(ds); n >= 30 || (n >= 10 && quartile <= budget) || (n >= 3 && time.Since(start) > 10*time.Second) {
			return quartile, median
		}
	}
}

// handlerTime is the time of one GET of path.
func handlerTime(t *testing.T, h http.Handler, path string) time.Duration {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	rec := httptest.NewRecorder()
	start := time.Now()
	h.ServeHTTP(rec, req)
	d := time.Since(start)
	if rec.Code != http.StatusOK {
		t.Fatalf("explore overlays: %d %s", rec.Code, rec.Body.Bytes())
	}
	return d
}

// wireTime is what the connection alone takes for the messages of one read of ids. A rootless
// container's published port can hold each message of such a size (40 KB for 2,000 rules) for about
// 208 ms, 0.83 s a read (#827, docs/server/database.md); any other connection takes about 1 ms.
func (e *oenv) wireTime(t *testing.T, ids []uuid.UUID, from, to time.Time) time.Duration {
	t.Helper()
	var d time.Duration
	if err := e.db.TxWith(itestCtx(t), e.org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		start := time.Now()
		err := tx.EchoOverlayParamsForTest(ctx, ids, from, to, overlays.WindowCap+1, overlays.BoundaryCap+1)
		d = time.Since(start)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return d
}

// TestExploreOverlaysBudget (#647 §4.4): 2,000 live rules of four queries; three match the shown
// query on B with 300 spans each (≤ 50 ms), and all 2,000 match a shared D with at
// least one span each (≤ 150 ms, besides the time the connection takes for messages of that size).
func TestExploreOverlaysBudget(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newOEnv(t, c)
			const shared = `sum(up{job="shared"})`
			four := func(a, b string) []rulespec.Query {
				return []rulespec.Query{promA(a), {Ref: "B", Lang: "promql", Text: b},
					{Ref: "C", Lang: "promql", Text: `sum(up{job="c"})`}, {Ref: "D", Lang: "promql", Text: shared}}
			}
			tmpl, _ := e.exploreRule(t, "Template", "", "A", four(`up{job="template"}`, `up{job="b"}`)...)
			// 1,996 copies of the template, each with its own A.
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_team_id, owner_sa_id, title, kind,
				head_version, etag, paused, managed_by, shard)
				SELECT org_id, gen_random_uuid(), 'bulk-' || lpad(g::text, 4, '0'), folder_id, owner_team_id, owner_sa_id, 'Bulk ' || g, kind,
				  1, 1, false, managed_by, shard
				FROM alert_rules, generate_series(1, 1996) g WHERE id = $1`, tmpl)
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash,
				author_kind, author_id, source)
				SELECT r.org_id, r.id, 1, jsonb_set(v.spec, '{queries,0,text}', to_jsonb('up{job="' || r.uid || '"}')), v.schema_version,
				  v.content_hash, v.author_kind, v.author_id, v.source
				FROM alert_rules r JOIN alert_rule_versions v ON v.rule_id = $1 AND v.version = 1 WHERE r.uid LIKE 'bulk-%'`, tmpl)
			var three []uuid.UUID
			for i := range 3 {
				id, _ := e.exploreRule(t, fmt.Sprintf("Match %d", i), "", "A", four(fmt.Sprintf(`up{job="m%d"}`, i), explorePromQL)...)
				three = append(three, id)
			}
			from := base.Add(-time.Hour)
			for _, id := range three {
				e.flips(t, id, from, 300)
			}
			// One span for every other rule.
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind,
				from_state, to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
				SELECT r.org_id, 13, $1::timestamptz + make_interval(secs => o * 60), gen_random_uuid(), r.id, r.head_version,
				  int8send(1::bigint), 'state', CASE o WHEN 0 THEN 'normal' ELSE 'firing' END, CASE o WHEN 0 THEN 'firing' ELSE 'normal' END,
				  $1, 0, 0, 'SEV2', (SELECT b.id FROM tenant_bindings b LIMIT 1), '{}', 1, 'ok'
				FROM alert_rules r, generate_series(0, 1) o WHERE r.id <> ALL($2::uuid[])`, from.Add(5*time.Minute), three)
			if n := storetest.OpenSession(t, e.tdb.SuperURL).String("SELECT count(*)::text FROM alert_rules WHERE deleted_at IS NULL"); n != "2000" {
				t.Fatalf("%s live rules, want 2000", n)
			}
			h := e.handler(t, nil)
			few := explorePath("default", exploreHashes(t, "promql", explorePromQL), from, base)
			all := explorePath("default", exploreHashes(t, "promql", shared), from, base)
			if r := get(t, h, few); len(r.rules()) != 3 {
				t.Fatalf("%d rules match on B, want 3", len(r.rules()))
			}
			if r := get(t, h, all); len(r.rules()) != 2000 {
				t.Fatalf("%d rules match on D, want 2000", len(r.rules()))
			}
			var ids []uuid.UUID
			for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT id::text FROM alert_rules WHERE deleted_at IS NULL") {
				ids = append(ids, uuid.MustParse(r[0]))
			}
			wire, _ := quickly(t, time.Hour, func() time.Duration { return e.wireTime(t, ids, from, base) })
			bFew, bAll := 50*time.Millisecond*timeFactor, wire+150*time.Millisecond*timeFactor
			dFew, mFew := quickly(t, bFew, func() time.Duration { return handlerTime(t, h, few) })
			dAll, mAll := quickly(t, bAll, func() time.Duration { return handlerTime(t, h, all) })
			t.Logf("3 matches: quartile %v, median %v; 2,000 matches: quartile %v, median %v, of which the connection %v", dFew, mFew, dAll, mAll, wire)
			if dFew > bFew {
				t.Errorf("3 matches: %v, over %v", dFew, bFew)
			}
			if dAll > bAll {
				t.Errorf("2,000 matches: %v, over %v with the connection's %v", dAll, bAll, wire)
			}
		})
	}
}
