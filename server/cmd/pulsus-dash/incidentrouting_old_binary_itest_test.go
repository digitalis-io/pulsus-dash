//go:build itest

package main

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// incidentRoutingMigration is the schema version that added incident routing (#694).
const incidentRoutingMigration = 32

// TestIncidentRoutingOldBinary (T11-015, #694 §3.1): the previous release (before migration 32)
// serves on schema 32: its /readyz answers 200, it leads and its evaluator moves a rule's instance
// to firing; it never writes the incident routing tables or a transition's incident.
func TestIncidentRoutingOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= incidentRoutingMigration {
		t.Skip("incident routing needs a previous release before migration 32")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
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
				now := strconv.FormatInt(time.Now().Unix(), 10)
				_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[{"metric":{"entity_id":"e1"},"value":[` + now + `,"1"]}]}}`))
			}))
			t.Cleanup(up.Close)
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: up.URL}}, nil
			}
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			if v := storetest.QueryInt(t, db.SuperURL, "SELECT max(version_id) FROM goose_db_version"); v < incidentRoutingMigration {
				t.Fatalf("schema %d, want at least %d", v, incidentRoutingMigration)
			}
			kek, _ := kekFile(t, t.TempDir(), "kek")
			old := startOldWithDatasource(t, bin, db, up.URL, "kek:\n  provider: file\n  key_ref: file:"+kek+"\n")
			rule := []byte(`{"spec":{"title":"routing","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],
				"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2"}}`)
			if code, _, b := doAt(t, old, "POST", "/api/dash/v1/alerting/rules", rule); code != 201 {
				t.Fatalf("old create rule = %d %s", code, b)
			}
			waitUntil(t, 90*time.Second, "the previous release's firing instance", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_instances WHERE state = 'firing'") == 1
			})
			if n := storetest.QueryInt(t, db.SuperURL, `SELECT (SELECT count(*) FROM incident_routes) + (SELECT count(*) FROM incident_route_fallbacks)
				+ (SELECT count(*) FROM alert_transitions WHERE incident_id IS NOT NULL)`); n != 0 {
				t.Errorf("the previous release wrote %d incident routing rows", n)
			}
		})
	}
}
