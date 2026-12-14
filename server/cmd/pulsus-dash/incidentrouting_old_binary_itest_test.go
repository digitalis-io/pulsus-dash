//go:build itest

package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// incidentRoutingMigration is the schema version that added incident routing (#694).
const incidentRoutingMigration = 33

// TestIncidentRoutingOldBinary (T11-015, #694 §3.1): the previous release (before migration 33)
// serves on schema 33: its /readyz answers 200, it leads and its evaluator moves a rule's instance
// to firing; it never writes the incident routing tables or a transition's incident.
func TestIncidentRoutingOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= incidentRoutingMigration {
		t.Skip("incident routing needs a previous release before migration 33")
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

// TestIncidentRoutingUpgradeOldBinary (#694 code review r1 #2): the previous release groups two
// rules firing on one entity into one incident (its grouper writes no stamp and no instance
// mapping) and its dispatcher ingests them. After the upgrade, a policy routing everything to a new
// receiver by incident places both open episodes in that incident's one group, resolved from the
// active membership: one group, one page.
func TestIncidentRoutingUpgradeOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= incidentRoutingMigration {
		t.Skip("incident routing needs a previous release before migration 33")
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
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			kek, _ := kekFile(t, t.TempDir(), "kek")
			extra := "kek:\n  provider: file\n  key_ref: file:" + kek + "\n" +
				"egress:\n  allow_http: true\n  exceptions: [{org: " + org + ", cidr: 127.0.0.0/8}]\n"
			old, stop := startOldDatasourceStoppable(t, bin, db, up.URL, extra)
			for _, title := range []string{"disk", "cpu"} {
				rule := []byte(`{"spec":` + ruleSpec(title, "30s") + `}`)
				if code, _, b := doAt(t, old, "POST", "/api/dash/v1/alerting/rules", rule); code != 201 {
					t.Fatalf("old create rule = %d %s", code, b)
				}
			}
			waitUntil(t, 5*time.Minute, "the previous release's incident of both rules", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM incident_alerts WHERE active") == 2 &&
					storetest.QueryInt(t, db.SuperURL, "SELECT count(DISTINCT incident_id) FROM incident_alerts") == 1 &&
					storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_events WHERE kind = 'transition' AND consumed_at IS NULL") == 0
			})
			if n := storetest.QueryInt(t, db.SuperURL, `SELECT (SELECT count(*) FROM alert_transitions WHERE incident_id IS NOT NULL)
				+ (SELECT count(*) FROM alert_instances WHERE incident_id IS NOT NULL)`); n != 0 {
				t.Fatalf("the previous release wrote %d incident mappings; the test needs none", n)
			}
			stop()
			// This release takes over, its query source firing on the same entity.
			cfg, env := dbConfig(t, db, seedYAML+extra)
			p := &pipelineEnv{db: db, org: org, cfg: cfg, env: append(env, deliveryOn), rc: notifytest.NewReceiver(t)}
			src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
				return eval.Answer{Series: []eval.Series{{Labels: []keyhash.Label{{Name: "entity_id", Value: "e1"}}, Value: 1}}}, nil
			}}
			s := p.serve(t, src)
			defer s.stop(t)
			p.incidentRoute(t, s.addr, `{"receiver":"hook","groupBy":["@incident"],"routes":[]}`)
			waitUntil(t, 2*time.Minute, "the switch to the incident route", func() bool {
				return storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM notify_alerts a JOIN notify_groups g ON g.org_id = a.org_id
					AND g.group_hash = a.group_hash WHERE g.receiver_ref = 'hook' AND a.ends_at IS NULL`) == 2
			})
			keys := storetest.QueryString(t, db.SuperURL, "SELECT string_agg(group_key, ',' ORDER BY group_key) FROM notify_groups WHERE receiver_ref = 'hook'")
			if strings.Contains(keys, ",") || !strings.Contains(keys, "|@incident=") {
				t.Fatalf("groups at hook %s, want the incident's one group", keys)
			}
			p.rc.Wait(t, 1, time.Minute)
			time.Sleep(20 * time.Second)
			ps := pages(t, p)
			if len(ps) != 1 || ps[0].Alerts != 2 {
				raw, _ := json.Marshal(ps)
				t.Errorf("pages %s, want one page with both alerts", raw)
			}
		})
	}
}
