//go:build itest

package overlays_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/overlays"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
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
			if !e.hidden[r.ID] {
				out = append(out, r.ID)
			}
		}
		return out, nil
	}
	svc := overlays.New(e.db, pol, filter)
	now := func() time.Time { return base }
	overlays.SetNow(svc, now)
	d := gateway.Deps{AlertOverlays: svc, Org: e.org, Now: now}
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
