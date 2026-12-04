//go:build itest

package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestAlertingPartitions: migrate creates the alerting leaves (4 months of transitions, 8 days of
// stats), each under RLS; maintenance is idempotent; a planted relation fails with PD001 (T11-008).
func TestAlertingPartitions(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			leaves := func(parent string) [][]string {
				return storetest.QueryRows(t, db.SuperURL, `SELECT c.relname::text, (c.relrowsecurity AND c.relforcerowsecurity)::text,
					(SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'org_isolation')::text
					FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = $1::regclass ORDER BY 1`, parent)
			}
			now := time.Now().UTC()
			months, days := leaves("public.alert_transitions_r13"), leaves("public.rule_eval_stats_r30")
			if len(months) != 4 || len(days) != 8 {
				t.Fatalf("%d monthly and %d daily leaves, want 4 and 8: %v %v", len(months), len(days), months, days)
			}
			if want := "alert_transitions_r13_" + now.Format("2006_01"); months[0][0] != want {
				t.Errorf("first monthly leaf %s, want %s", months[0][0], want)
			}
			if want := "rule_eval_stats_r30_" + now.Format("2006_01_02"); days[0][0] != want {
				t.Errorf("first daily leaf %s, want %s", days[0][0], want)
			}
			for _, l := range append(months, days...) {
				if l[1] != "true" || l[2] != "1" {
					t.Errorf("leaf %s: rls %s, org_isolation %s; want true and 1", l[0], l[1], l[2])
				}
			}
			d := openApp(t, db)
			rep, err := d.MaintainAlertingPartitions(itestCtx(t))
			if err != nil || rep.Created != 0 || rep.Dropped != 0 {
				t.Errorf("second maintenance = %+v, %v; want nothing created or dropped", rep, err)
			}
			last := days[len(days)-1][0]
			storetest.Exec(t, db.SuperURL, "DROP TABLE public."+last)
			storetest.Exec(t, db.SuperURL, "CREATE TABLE public."+last+" (x int)")
			if _, err := d.MaintainAlertingPartitions(itestCtx(t)); storetest.Code(err) != "PD001" {
				t.Errorf("maintenance with a planted %s = %v, want SQLSTATE PD001", last, err)
			}
		})
	}
}

// TestPartitionsMaintainDeliveries: migrate creates the class-13 delivery leaves (this month and 3
// ahead), each under forced RLS with org_isolation; the app role cannot reach a leaf directly
// (T11-021).
func TestPartitionsMaintainDeliveries(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			rows := storetest.QueryRows(t, db.SuperURL, `SELECT c.relname::text, (c.relrowsecurity AND c.relforcerowsecurity)::text,
				(SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'org_isolation')::text
				FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'public.notification_deliveries_r13'::regclass ORDER BY 1`)
			if len(rows) != 4 {
				t.Fatalf("%d delivery leaves, want 4: %v", len(rows), rows)
			}
			now := time.Now().UTC()
			for k, r := range rows {
				m := time.Date(now.Year(), now.Month()+time.Month(k), 1, 0, 0, 0, 0, time.UTC)
				if want := "notification_deliveries_r13_" + m.Format("2006_01"); r[0] != want {
					t.Errorf("leaf %d %s, want %s", k, r[0], want)
				}
				if r[1] != "true" || r[2] != "1" {
					t.Errorf("leaf %s: rls %s, org_isolation %s; want true and 1", r[0], r[1], r[2])
				}
			}
			d := openApp(t, db)
			if rep, err := d.MaintainAlertingPartitions(itestCtx(t)); err != nil || rep.Created != 0 {
				t.Errorf("second maintenance = %+v, %v; want nothing created", rep, err)
			}
			if code := storetest.ExecCode(t, db.AppURL, "SELECT count(*) FROM public."+rows[0][0]); code != "42501" {
				t.Errorf("app SELECT on a leaf = SQLSTATE %q, want 42501", code)
			}
		})
	}
}

// historyParents are the four monthly class-13 parents (#576 §4.4).
var historyParents = []string{"alert_transitions_r13", "notification_deliveries_r13", "notification_job_log_r13", "alert_notifications_r13"}

// itest:retention-drop (TestRetentionDrop, ALR-084, T11-008, T11-010, T11-021): under each of the
// four monthly parents, an owner's leaf of month −14 is dropped and one of month −12 kept; rows
// below the 13-month floor are invisible before the drop; a relation planted where a leaf belongs
// fails the maintenance with PD001.
func TestRetentionDrop(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := bootstrapOrg(t, db)
			now := time.Now().UTC()
			month := func(k int) (string, time.Time, time.Time) {
				lo := time.Date(now.Year(), now.Month()+time.Month(k), 1, 0, 0, 0, 0, time.UTC)
				return lo.Format("2006_01"), lo, lo.AddDate(0, 1, 0)
			}
			for _, p := range historyParents {
				for _, k := range []int{-14, -12} {
					sfx, lo, hi := month(k)
					storetest.Exec(t, db.SuperURL, "CREATE TABLE public."+p+"_"+sfx+" PARTITION OF public."+p+" FOR VALUES FROM ('"+
						lo.Format(time.RFC3339)+"') TO ('"+hi.Format(time.RFC3339)+"')")
					storetest.Exec(t, db.SuperURL, "ALTER TABLE public."+p+"_"+sfx+" OWNER TO pulsus_owner")
				}
			}
			_, old, _ := month(-14)
			old = old.Add(24 * time.Hour)
			inserts := []string{
				`INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state, from_since,
				  flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
				  VALUES ($1, 13, $2, gen_random_uuid(), gen_random_uuid(), 1, '\x0102030405060708', 'state', 'normal', 'firing', $2, 0, 0, 'SEV2',
				  gen_random_uuid(), '{}', 1, 'ok')`,
				`INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, attempt, status, fencing)
				  VALUES ($1, 13, $2, gen_random_uuid(), '\x00', 'default', '{default}', 1, 'delivered', 1)`,
				`INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid, integration_kind, route_id, reason,
				  alerts, truncated, outcome, attempts, frozen_at) VALUES ($1, 13, $2, gen_random_uuid(), gen_random_uuid(), 'hook', 'webhook', 'default',
				  'first', 1, 0, 'delivered', 1, $2)`,
				`INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
				  VALUES ($1, 13, $2, gen_random_uuid(), gen_random_uuid(), '\x0102030405060708', $2, 'firing', 'firing')`,
			}
			for _, q := range inserts {
				storetest.Exec(t, db.SuperURL, q, uuid.UUID(org), old)
			}
			for _, table := range []string{"alert_transitions", "notification_deliveries", "notification_job_log", "alert_notifications"} {
				var n int64
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					var err error
					n, err = tx.QueryIntForTest(ctx, "SELECT count(*) FROM "+table)
					return err
				})
				if err != nil || n != 0 {
					t.Errorf("%s: %d rows below the floor visible (%v), want 0", table, n, err)
				}
			}
			if _, err := d.MaintainAlertingPartitions(itestCtx(t)); err != nil {
				t.Fatalf("maintenance: %v", err)
			}
			for _, p := range historyParents {
				for _, k := range []int{-14, -12} {
					sfx, _, _ := month(k)
					exists := storetest.QueryString(t, db.SuperURL, "SELECT (to_regclass('public."+p+"_"+sfx+"') IS NOT NULL)::text")
					if want := map[int]string{-14: "false", -12: "true"}[k]; exists != want {
						t.Errorf("%s_%s exists %s, want %s", p, sfx, exists, want)
					}
				}
				ahead, _, _ := month(3)
				if storetest.QueryString(t, db.SuperURL, "SELECT (to_regclass('public."+p+"_"+ahead+"') IS NOT NULL)::text") != "true" {
					t.Errorf("%s_%s (3 months ahead) is missing", p, ahead)
				}
			}
			ahead, _, _ := month(3)
			planted := "notification_job_log_r13_" + ahead
			storetest.Exec(t, db.SuperURL, "DROP TABLE public."+planted)
			storetest.Exec(t, db.SuperURL, "CREATE TABLE public."+planted+" (x int)")
			if _, err := d.MaintainAlertingPartitions(itestCtx(t)); storetest.Code(err) != "PD001" {
				t.Errorf("maintenance with a planted %s = %v, want SQLSTATE PD001", planted, err)
			}
		})
	}
}
