//go:build itest

package store

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func superQuery(t *testing.T, url, sql string) [][]string {
	t.Helper()
	conn, err := pgx.Connect(itestCtx(t), url)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	rows, err := conn.Query(itestCtx(t), sql)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out [][]string
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			t.Fatal(err)
		}
		row := make([]string, len(vals))
		for i, v := range vals {
			switch v := v.(type) {
			case string:
				row[i] = v
			case bool:
				if v {
					row[i] = "t"
				} else {
					row[i] = "f"
				}
			}
		}
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestSchemaConventions(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			tables := superQuery(t, db.SuperURL, `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
				EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'org_isolation')
				FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY 1`)
			if len(tables) == 0 {
				t.Fatal("no tables")
			}
			leaf, _, _ := storetest.Leaf(0)
			seen := map[string]bool{}
			for _, r := range tables {
				seen[r[0]] = true
			}
			now := time.Now().UTC()
			for _, want := range []string{"job_leases", "members", "folders", "boards", "board_versions", "board_imports", "board_events", "audit_events", "audit_events_r13", leaf, "audit_chain_heads", "audit_chain_cuts", "audit_export_cursors", "stars", "recent_views", "annotations", "alert_rules", "alert_rule_versions", "alert_rule_links",
				"alert_instances", "alert_events", "alert_transitions", "alert_transitions_r13", "alert_transitions_r13_" + now.Format("2006_01"),
				"rule_eval_stats", "rule_eval_stats_r30", "rule_eval_stats_r30_" + now.Format("2006_01_02"), "data_keys", "secrets",
				"contact_points", "delivery_jobs", "notification_deliveries", "notification_deliveries_r13", "notification_deliveries_r13_" + now.Format("2006_01"), "redaction_policies",
				"notify_route_state", "dispatch_state", "notify_groups", "notify_alerts", "nflog_lineages", "nflog",
				"notification_job_log", "notification_job_log_r13", "notification_job_log_r13_" + now.Format("2006_01"),
				"alert_notifications", "alert_notifications_r13", "alert_notifications_r13_" + now.Format("2006_01"),
				"pipeline_alerts", "pipeline_notify_state", "pipeline_lanes", "pipeline_member_sent", "pipeline_integration_health",
				"pipeline_integration_outcomes", "notification_hour_counts", "notify_tickets", "alert_rule_idempotency", "alert_rule_batch_idempotency", "heartbeat_state", "deployment_heartbeat", "delivery_activation", "capability_activation", "notify_rate_buckets",
				"notify_integration_hosts", "notify_digests", "notify_digest_members", "alert_ack_seq", "alert_ack_log", "retention_policies", "retention_progress",
				"org_sequences", "incidents", "incident_alerts", "incident_grouper_state", "incident_grouper_pending", "push_subscription_state",
				"notification_templates",
				"incident_routes", "incident_route_fallbacks", "incident_origin_results", "incident_origin_runs"} {
				if !seen[want] {
					t.Errorf("table %s is missing", want)
				}
			}
			for _, r := range tables {
				// Not tenant tables: the install record and the coordination tables (T11 §4.6).
				if r[0] == "goose_db_version" || r[0] == "install_state" || r[0] == "job_leases" || r[0] == "members" || r[0] == "delivery_activation" ||
					r[0] == "capability_activation" {
					continue
				}
				if r[1] != "t" || r[2] != "t" || r[3] != "t" {
					t.Errorf("table %s: rowsecurity=%s force=%s org_isolation=%s, want all true", r[0], r[1], r[2], r[3])
				}
			}
			idx := superQuery(t, db.SuperURL, `SELECT i.relname, a.attname
				FROM pg_index x
				JOIN pg_class i ON i.oid = x.indexrelid
				JOIN pg_class t ON t.oid = x.indrelid
				JOIN pg_namespace n ON n.oid = t.relnamespace
				JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = x.indkey[0]
				WHERE n.nspname = 'public' ORDER BY 1`)
			var exceptions []string
			for _, r := range idx {
				if r[1] != "org_id" {
					exceptions = append(exceptions, r[0])
				}
			}
			sort.Strings(exceptions)
			want := "api_tokens_secret,capability_activation_pkey,delivery_activation_pkey,goose_db_version_pkey,install_state_pkey,job_leases_pkey,members_pkey,orgs_pkey,orgs_slug_key,sessions_pkey"
			if got := strings.Join(exceptions, ","); got != want {
				t.Errorf("indexes not leading with org_id = %s, want exactly %s", got, want)
			}
		})
	}
}

// TestDispatchGrants (#601 §3.2, T11-003): the dispatcher's six tables carry the RLS template and
// exactly the app role's grants of migration 13; alert_events gains DELETE (the prune).
func TestDispatchGrants(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			want := map[string]string{"notify_groups": "SELECT,INSERT,UPDATE,DELETE", "notify_alerts": "SELECT,INSERT,UPDATE,DELETE",
				"nflog_lineages": "SELECT,INSERT,UPDATE,DELETE", "notify_route_state": "SELECT,INSERT,UPDATE", "dispatch_state": "SELECT,INSERT,UPDATE",
				"nflog": "SELECT,INSERT,DELETE", "alert_events": "SELECT,INSERT,UPDATE,DELETE"}
			for table, privs := range want {
				var got []string
				for _, p := range []string{"SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"} {
					if storetest.QueryString(t, db.SuperURL, "SELECT has_table_privilege('pulsus_app', $1, $2)::text", "public."+table, p) == "true" {
						got = append(got, p)
					}
				}
				if strings.Join(got, ",") != privs {
					t.Errorf("%s: pulsus_app has %v, want %s", table, got, privs)
				}
			}
			rls := superQuery(t, db.SuperURL, `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity AND c.relforcerowsecurity
				  AND c.relname IN ('notify_route_state', 'dispatch_state', 'notify_groups', 'notify_alerts', 'nflog_lineages', 'nflog')
				  AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'org_isolation') ORDER BY 1`)
			var names []string
			for _, r := range rls {
				names = append(names, r[0])
			}
			if got := strings.Join(names, ","); got != "dispatch_state,nflog,nflog_lineages,notify_alerts,notify_groups,notify_route_state" {
				t.Errorf("RLS template on %s, want the six dispatcher tables", got)
			}
		})
	}
}

func TestNoExtensions(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM pg_extension WHERE extname <> 'plpgsql'"); n != 0 {
				t.Fatalf("%d extensions besides plpgsql, want 0 (T11-001)", n)
			}
		})
	}
}

func TestRoleAttributes(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			rows := superQuery(t, db.SuperURL, `SELECT rolname, rolbypassrls, rolsuper FROM pg_roles
				WHERE rolname IN ('pulsus_app', 'pulsus_owner', 'pulsus_maint') ORDER BY 1`)
			got := map[string][2]string{}
			for _, r := range rows {
				got[r[0]] = [2]string{r[1], r[2]}
			}
			want := map[string][2]string{"pulsus_app": {"f", "f"}, "pulsus_maint": {"t", "f"}, "pulsus_owner": {"f", "f"}}
			for role, w := range want {
				if got[role] != w {
					t.Errorf("%s: bypassrls,super = %v, want %v", role, got[role], w)
				}
			}
		})
	}
}

// TestCredentialsRefCheck holds the tenant_bindings.credentials_ref CHECK to the same cases as the
// Go rule (internal/config/testdata/credentials_refs.json; review r1 #3).
func TestCredentialsRefCheck(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "config", "testdata", "credentials_refs.json"))
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Ref   string `json:"ref"`
		Valid bool   `json:"valid"`
		Why   string `json:"why"`
	}
	if err := json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			for i, tc := range cases {
				id, _ := core.NewID()
				code := storetest.ExecCode(t, db.SuperURL,
					"INSERT INTO tenant_bindings (org_id, id, slug, datasource_url, credentials_ref) VALUES ($1::uuid, $2, $3, 'http://localhost:9', $4)",
					org, id, fmt.Sprintf("case-%d", i), tc.Ref)
				want := "23514"
				if tc.Valid {
					want = ""
				}
				if code != want {
					t.Errorf("%s: SQLSTATE %q, want %q", tc.Why, code, want)
				}
			}
		})
	}
}
