//go:build itest

package linkstate_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-link-lifecycle, the sweeper (plan #579 §3.4, §5): a page cursor that passes every
// uid, a budget per pass and a backoff per board, so a board it cannot evaluate never starves the
// ones after it; and the rows a previous release left stale in any commit order.

type sweepEnv struct {
	tdb *storetest.TestDB
	app *store.Db
	org core.OrgID
}

func sweepCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

func newSweepEnv(t *testing.T, c storetest.Cluster) *sweepEnv {
	t.Helper()
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(sweepCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	app, err := store.Open(sweepCtx(t), tdb.AppURL, 8)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(app.Close)
	st, err := app.InstallState(sweepCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	return &sweepEnv{tdb: tdb, app: app, org: st.BootstrapOrg}
}

func (e *sweepEnv) rc() *core.RequestCtx {
	return &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-sweep", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
}

var rate5m = func() string {
	h, _ := alertlinks.QueryHash([]alertlinks.Query{{Ref: "A", Lang: "promql", Text: "rate(x[5m])"}}, []string{"A"})
	return h
}()

// rule creates a rule over A rate(x[5m]) linked to the boards' p-1 at version 42; it returns its
// uid and id.
func (e *sweepEnv) rule(t *testing.T, title string, boardUIDs ...string) (string, uuid.UUID) {
	t.Helper()
	ref, op, v := "A", "above", 1.0
	r := rulespec.Rule{Title: title, OwnerTeam: "payments", Kind: "threshold",
		Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: "rate(x[5m])"}},
		Condition: rulespec.Condition{Type: "threshold", Ref: &ref, Op: &op, Value: &v}, Interval: "1m", For: "0", Severity: "SEV2"}
	for _, b := range boardUIDs {
		r.Links = append(r.Links, rulespec.Link{Board: b, Panel: "p-1", Refs: []string{"A"},
			Source: rulespec.LinkSource{BoardVersion: 42, QueryHash: rate5m}})
	}
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	got, err := rules.New(e.app, nil).CreateRule(sweepCtx(t), e.rc(), raw)
	if err != nil {
		t.Fatal(err)
	}
	return got.UID, got.ID
}

// boardSQL inserts a live board uid at version v (schema sv) whose p-1 queries text, as the
// superuser.
func (e *sweepEnv) boardSQL(t *testing.T, uid string, v, sv int64, text string) {
	t.Helper()
	specJSON, err := json.Marshal(map[string]any{"title": uid, "sections": []any{}, "panels": []any{map[string]any{"id": "p-1", "title": "Rate",
		"grid": map[string]int{"x": 0, "y": 0, "w": 6, "h": 8}, "query": map[string]string{"lang": "promql", "text": text}, "vis": map[string]string{"kind": "line"}}}})
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, e.tdb.SuperURL, `WITH b AS (INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag)
		SELECT $1, gen_random_uuid(), $2, f.id, $2, $3, 1 FROM folders f WHERE f.org_id = $1 AND f.uid = 'root' RETURNING org_id, id)
		INSERT INTO board_versions (org_id, board_id, version, spec, schema_version, content_hash, author_kind, source)
		SELECT b.org_id, b.id, $3, $4::jsonb, $5, sha256(convert_to($2, 'UTF8')), 'local', 'ui' FROM b`,
		uuid.UUID(e.org), uid, v, string(specJSON), sv)
}

// staleLink inserts a link row of rule on board's p-1 as a previous release would (unverified,
// no checked head).
func (e *sweepEnv) staleLink(t *testing.T, rule uuid.UUID, board string) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rule_links (org_id, rule_id, board_uid, panel_id, refs, origin, source_board_version,
		source_query_hash, rule_query_hash) VALUES ($1, $2, $3, 'p-1', '{A}', false, 42, decode($4, 'hex'), decode($4, 'hex'))`,
		uuid.UUID(e.org), rule, board, rate5m[len("sha256:"):])
}

func (e *sweepEnv) row(t *testing.T, board string) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, `SELECT string_agg(link_state || '/' || coalesce(drift, '') || '/' || coalesce(unlinked_reason, '') || '/' ||
		coalesce(checked_board_version::text, 'NULL') || '/' || coalesce(checked_board_deleted::text, 'NULL'), ',') FROM alert_rule_links WHERE board_uid = $1`, board)
}

func TestSweeperNoStarvation(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newSweepEnv(t, c)
			_, rule := e.rule(t, "swept")
			for i := 1; i <= 150; i++ {
				uid := "a-" + string(rune('0'+i/100)) + string(rune('0'+i/10%10)) + string(rune('0'+i%10))
				e.boardSQL(t, uid, 1, 99, "rate(x[5m])")
				e.staleLink(t, rule, uid)
			}
			for _, z := range []string{"z-1", "z-2", "z-3", "z-4", "z-5"} {
				e.boardSQL(t, z, 42, spec.BoardSchemaVersion, "rate(x[5m])")
				e.staleLink(t, rule, z)
			}
			t0 := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
			now := t0
			s := linkstate.NewSweeper(e.app, nil, linkstate.SweepOptions{Budget: 100, Now: func() time.Time { return now }})
			pass := func(name string, at time.Duration, want int) {
				t.Helper()
				now = t0.Add(at)
				got, err := s.Pass(sweepCtx(t))
				if err != nil {
					t.Fatalf("%s: %v", name, err)
				}
				if got != want {
					t.Errorf("%s at +%v evaluated %d boards, want %d", name, at, got, want)
				}
			}
			pass("p1", 0, 100)
			if got := e.row(t, "z-1"); got != "unverified///NULL/NULL" {
				t.Errorf("z-1 after p1: %s, want untouched", got)
			}
			pass("p2", 0, 55)
			if got := e.row(t, "z-1"); got != "inSync///42/false" {
				t.Errorf("z-1 after p2: %s, want inSync at 42", got)
			}
			pass("p3", time.Minute, 0)
			pass("p4", 21*time.Minute, 100)
			pass("p5", 21*time.Minute, 50)
			pass("p6", 22*time.Minute, 0)

			// A failing transaction backs off alike.
			e.boardSQL(t, "y-1", 42, spec.BoardSchemaVersion, "rate(x[5m])")
			e.staleLink(t, rule, "y-1")
			s.SetBeforeEval(func(_ core.OrgID, uid string) error {
				if uid == "y-1" {
					return errors.New("injected")
				}
				return nil
			})
			pass("p7", 22*time.Minute, 1)
			pass("p8", 22*time.Minute, 0)
			pass("p9", 43*time.Minute, 1)
			pass("p10", 43*time.Minute, 0)
			if got := e.row(t, "y-1"); got != "unverified///NULL/NULL" {
				t.Errorf("y-1 after failing passes: %s, want unverified", got)
			}
		})
	}
}

func TestSweeperOldBinaryRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newSweepEnv(t, c)
			// Ensure the root folder (a rule create makes it), then the boards at version 42.
			_, r3 := e.rule(t, "old release's rule")
			for _, b := range []string{"b-a", "b-b", "b-c"} {
				e.boardSQL(t, b, 42, spec.BoardSchemaVersion, "rate(x[5m])")
			}
			uid, _ := e.rule(t, "this release's rule", "b-a", "b-b")
			// The previous release, in one open transaction: (a) saves b-a at 43 with A [1m], (b)
			// deletes b-b, (c) inserts a link row to b-c; no link lock, no recompute.
			v43, _ := json.Marshal(map[string]any{"title": "b-a", "sections": []any{}, "panels": []any{map[string]any{"id": "p-1", "title": "Rate",
				"grid": map[string]int{"x": 0, "y": 0, "w": 6, "h": 8}, "query": map[string]string{"lang": "promql", "text": "rate(x[1m])"}, "vis": map[string]string{"kind": "line"}}}})
			commit := storetest.InTx(t, e.tdb.SuperURL, `WITH v AS (INSERT INTO board_versions (org_id, board_id, version, spec, schema_version, content_hash, author_kind, source)
				SELECT org_id, id, 43, $2::jsonb, $3, sha256('v43'), 'local', 'ui' FROM boards WHERE org_id = $1 AND uid = 'b-a'),
				h AS (UPDATE boards SET head_version = 43, etag = etag + 1 WHERE org_id = $1 AND uid = 'b-a'),
				d AS (UPDATE boards SET deleted_at = now(), etag = etag + 1 WHERE org_id = $1 AND uid = 'b-b'),
				l AS (INSERT INTO alert_rule_links (org_id, rule_id, board_uid, panel_id, refs, origin, source_board_version, source_query_hash, rule_query_hash)
				      VALUES ($1, $4, 'b-c', 'p-1', '{A}', false, 42, decode($5, 'hex'), decode($5, 'hex')))
				SELECT 1`, uuid.UUID(e.org), string(v43), spec.BoardSchemaVersion, r3, rate5m[len("sha256:"):])
			// This release's PUT checks at 42 and commits first.
			svc := rules.New(e.app, nil)
			cur, err := svc.GetRule(sweepCtx(t), e.rc(), uid)
			if err != nil {
				t.Fatal(err)
			}
			var m map[string]any
			if err := json.Unmarshal(cur.Spec, &m); err != nil {
				t.Fatal(err)
			}
			m["title"] = "renamed"
			raw, _ := json.Marshal(m)
			if _, err := svc.SaveRule(sweepCtx(t), e.rc(), uid, cur.ETag, raw); err != nil {
				t.Fatal(err)
			}
			if got := e.row(t, "b-a"); got != "inSync///42/false" {
				t.Fatalf("b-a after the PUT: %s, want inSync at 42", got)
			}
			commit()
			s := linkstate.NewSweeper(e.app, nil, linkstate.SweepOptions{Budget: 500})
			if n, err := s.Pass(sweepCtx(t)); err != nil || n != 3 {
				t.Errorf("pass: %d boards, %v; want 3", n, err)
			}
			for b, w := range map[string]string{"b-a": "drifted/panel//43/false", "b-b": "unlinked//boardDeleted/42/true", "b-c": "inSync///42/false"} {
				if got := e.row(t, b); got != w {
					t.Errorf("%s: %s, want %s", b, got, w)
				}
			}
			if n, err := s.Pass(sweepCtx(t)); err != nil || n != 0 {
				t.Errorf("next pass: %d boards, %v; want 0", n, err)
			}
		})
	}
}
