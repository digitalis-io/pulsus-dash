//go:build itest

package main

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/config"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// incidentAPIMigration is the schema version of the incident API (#695): the ack and resolve
// columns, the resolve guard and the incident feed's triggers.
const incidentAPIMigration = 34

// vectorDatasource is an upstream whose instant queries answer one series {entity_id: e1} valued 1
// (empty when empty is set).
func vectorDatasource(t *testing.T, empty bool) *httptest.Server {
	t.Helper()
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/metadata"):
			_, _ = w.Write([]byte(`{"status":"success","data":{}}`))
			return
		case strings.HasSuffix(r.URL.Path, "/query_range"):
			_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"matrix","result":[]}}`))
			return
		}
		if empty {
			_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[]}}`))
			return
		}
		now := strconv.FormatInt(time.Now().Unix(), 10)
		_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[{"metric":{"entity_id":"e1"},"value":[` + now + `,"1"]}]}}`))
	}))
	t.Cleanup(up.Close)
	return up
}

// TestIncidentAPIOldBinary (T11-015, #695 §3.1): the previous release (before migration 34)
// serves on schema 34: its /readyz answers 200, it leads, and its grouper still groups a firing
// rule into an incident through the new triggers.
func TestIncidentAPIOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= incidentAPIMigration {
		t.Skip("the incident API needs a previous release before migration 34")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			up := vectorDatasource(t, false)
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: up.URL}}, nil
			}
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			if v := storetest.QueryInt(t, db.SuperURL, "SELECT max(version_id) FROM goose_db_version"); v < incidentAPIMigration {
				t.Fatalf("schema %d, want at least %d", v, incidentAPIMigration)
			}
			kek, _ := kekFile(t, t.TempDir(), "kek")
			old := startOldWithDatasource(t, bin, db, up.URL, "kek:\n  provider: file\n  key_ref: file:"+kek+"\n")
			rule := []byte(`{"spec":{"title":"incident api","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],
				"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2"}}`)
			if code, _, b := doAt(t, old, "POST", "/api/dash/v1/alerting/rules", rule); code != 201 {
				t.Fatalf("old create rule = %d %s", code, b)
			}
			waitUntil(t, 5*time.Minute, "the previous release's incident", func() bool {
				return storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM incidents i JOIN incident_alerts a ON a.org_id = i.org_id
					AND a.incident_id = i.id WHERE i.number = 1 AND i.status = 'open' AND a.active`) == 1
			})
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM incidents WHERE acked_at IS NOT NULL OR resolved_by IS NOT NULL"); n != 0 {
				t.Errorf("%d incidents with an ack or a human resolve, want none", n)
			}
		})
	}
}

// historyService is this release's incident API over db's app role with the KEK file kek.
func historyService(t *testing.T, appDB *store.Db, kek string) *history.Service {
	t.Helper()
	cfgPath := filepath.Join(t.TempDir(), "kek.yaml")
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
	pol, err := redact.NewLoader(redact.LoaderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	return history.New(appDB, pol, secrets.New(appDB, ring, slog.New(slog.DiscardHandler)))
}

// TestKeepsHumanResolveOldBinary (T11-015, #695 r1 #5): this release resolves INC-1 {A on e1};
// A then leaves and fires again within 15 minutes, and the previous release (which re-enters a
// resolved incident) leads the grouper's pass: the guard keeps INC-1 resolved as the human left
// it, A inactive since the resolve, and no member is added.
func TestKeepsHumanResolveOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= incidentAPIMigration {
		t.Skip("the resolve guard needs a previous release before migration 34")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx := itestCtx(t)
			up := vectorDatasource(t, true)
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: up.URL}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			org := core.OrgID(uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
			kek, _ := kekFile(t, t.TempDir(), "kek")
			appDB, err := store.Open(ctx, db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(appDB.Close)
			// This release groups A into INC-1 and a human resolves it.
			ra := incidentstest.Rule(t, db.SuperURL, org, "a", "SEV2")
			t0 := time.Now().UTC().Add(-30 * time.Minute)
			incidentstest.Instance(t, db.SuperURL, org, ra, 1, "firing", "e1", t0)
			incidentstest.Emit(t, db.SuperURL, org, incidentstest.Event{Rule: ra, Series: 1, To: "firing", At: t0, Entity: "e1"})
			g, err := incidents.New(incidents.Options{DB: appDB, Clock: time.Now})
			if err != nil {
				t.Fatal(err)
			}
			if err := g.Pass(ctx, &incidentstest.Writer{DB: appDB, F: incidentstest.Lease(t, db.SuperURL)}); err != nil {
				t.Fatalf("grouper pass: %v", err)
			}
			rc := &core.RequestCtx{Org: org, Actor: core.LocalActor(), RequestID: "itest-resolve", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
			if _, err := historyService(t, appDB, kek).SetIncident(ctx, rc, "INC-1", core.IncidentResolve, core.AllRules, nil); err != nil {
				t.Fatalf("resolve: %v", err)
			}
			// The resolve moves 10 minutes back (triggers off), so A's leave and re-fire after it are
			// settled for the previous release's grouper at once.
			conn, err := pgx.Connect(ctx, db.SuperURL)
			if err != nil {
				t.Fatal(err)
			}
			for _, q := range []string{"SET session_replication_role = replica",
				"UPDATE incidents SET resolved_at = resolved_at - interval '10 min', last_activity_at = last_activity_at - interval '10 min'",
				"UPDATE incident_alerts SET left_at = left_at - interval '10 min'"} {
				if _, err := conn.Exec(ctx, q); err != nil {
					t.Fatalf("%s: %v", q, err)
				}
			}
			_ = conn.Close(ctx)
			snap := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT i.status || '|' || i.resolved_at::text || '|' || coalesce(i.resolved_by::text, '') || '|' ||
					(SELECT string_agg(a.active::text || ' ' || coalesce(a.left_at::text, ''), ';') FROM incident_alerts a WHERE a.incident_id = i.id)
					FROM incidents i WHERE i.number = 1`)
			}
			before := snap()
			if !strings.HasPrefix(before, "resolved|") || !strings.Contains(before, core.LocalActor().ID.String()) || !strings.Contains(before, "|false ") {
				t.Fatalf("INC-1 after the resolve: %s", before)
			}
			ts := pgTimeOf(t, db.SuperURL, "SELECT resolved_at FROM incidents WHERE number = 1")
			incidentstest.Emit(t, db.SuperURL, org, incidentstest.Event{Rule: ra, Series: 1, To: "normal", At: ts.Add(time.Minute), Entity: "e1"})
			last := incidentstest.Emit(t, db.SuperURL, org, incidentstest.Event{Rule: ra, Series: 1, To: "firing", At: ts.Add(3 * time.Minute), Entity: "e1"})
			storetest.Exec(t, db.SuperURL, "UPDATE job_leases SET expires_at = now() - interval '1 second' WHERE job_key = $1", core.JobAlertingLeader)
			startOldWithDatasource(t, bin, db, up.URL, "kek:\n  provider: file\n  key_ref: file:"+kek+"\n")
			waitUntil(t, 3*time.Minute, "the previous release's grouper past A's re-fire", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT coalesce((SELECT after_id FROM incident_grouper_state), 0)") >= last
			})
			if after := snap(); after != before {
				t.Errorf("INC-1 changed by the previous release:\nbefore %s\nafter  %s", before, after)
			}
			if n := storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM incident_alerts a JOIN incidents i ON i.org_id = a.org_id
				AND i.id = a.incident_id WHERE i.number = 1`); n != 1 {
				t.Errorf("INC-1 has %d members, want A only", n)
			}
		})
	}
}
