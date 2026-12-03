//go:build itest

package store

import (
	"testing"
	"time"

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
