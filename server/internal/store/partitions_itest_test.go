//go:build itest

package store

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestAlertingPartitions: migrate creates the alerting leaves of the default classes (#641: from
// the class's retention back, so 13 months back to 3 ahead of transitions, 30 days back to 7 ahead
// of stats), each under RLS; maintenance is idempotent; a planted relation fails with PD001
// (T11-008).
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
			if len(months) != 17 || len(days) != 38 {
				t.Fatalf("%d monthly and %d daily leaves, want 17 and 38: %v %v", len(months), len(days), months, days)
			}
			first := time.Date(now.Year(), now.Month()-13, 1, 0, 0, 0, 0, time.UTC)
			if want := "alert_transitions_r13_" + first.Format("2006_01"); months[0][0] != want {
				t.Errorf("first monthly leaf %s, want %s", months[0][0], want)
			}
			if want := "rule_eval_stats_r30_" + now.AddDate(0, 0, -30).Format("2006_01_02"); days[0][0] != want {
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

// TestPartitionsMaintainDeliveries: migrate creates the class-13 delivery leaves (13 months back
// to 3 ahead, #641), each under forced RLS with org_isolation; the app role cannot reach a leaf
// directly (T11-021).
func TestPartitionsMaintainDeliveries(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			rows := storetest.QueryRows(t, db.SuperURL, `SELECT c.relname::text, (c.relrowsecurity AND c.relforcerowsecurity)::text,
				(SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'org_isolation')::text
				FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'public.notification_deliveries_r13'::regclass ORDER BY 1`)
			if len(rows) != 17 {
				t.Fatalf("%d delivery leaves, want 17: %v", len(rows), rows)
			}
			now := time.Now().UTC()
			for k, r := range rows {
				m := time.Date(now.Year(), now.Month()+time.Month(k-13), 1, 0, 0, 0, 0, time.UTC)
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
// four monthly parents, an owner's leaf of month −14 is dropped and the maintenance's own leaf of
// month −12 kept; rows below the 13-month floor are invisible before the drop; a relation planted
// where a leaf belongs fails the maintenance with PD001.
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
				for _, k := range []int{-14} {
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

// itest:retention-drop (TestRetentionDropPerClass, ALR-084, ENT-020, T11-008, T11-010, T11-021):
// for each class of Table 4.11a (alert_history 3–37 months, eval_health 30 and 90 days), an
// organisation on it (Set for the default and shorter classes; the policy row written whole for
// the longer ones, without the floor a change from the default keeps) sees no row older than its
// class; the maintenance drops the class's expired
// leaf (none held) and keeps its window from the class's retention to the horizon; no class
// parent exists for a class no organisation uses.
func TestRetentionDropPerClass(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			type tc struct {
				domain, table, col string
				class              int64
				daily              bool
			}
			cases := []tc{{"alert_history", "alert_transitions", "at", 3, false}, {"alert_history", "alert_transitions", "at", 6, false},
				{"alert_history", "alert_transitions", "at", 13, false}, {"alert_history", "alert_transitions", "at", 25, false},
				{"alert_history", "alert_transitions", "at", 37, false}, {"eval_health", "rule_eval_stats", "hour", 30, true},
				{"eval_health", "rule_eval_stats", "hour", 90, true}}
			for _, x := range cases {
				for _, unused := range cases {
					if unused.domain == x.domain && unused.class > x.class && unused.class != 13 && unused.class != 30 {
						p := fmt.Sprintf("%s_r%d", unused.table, unused.class)
						if storetest.QueryString(t, db.SuperURL, "SELECT (to_regclass('public."+p+"') IS NULL)::text") != "true" {
							t.Errorf("class %d: %s exists, no organisation uses it", x.class, p)
						}
					}
				}
				org := newOrg(t, db, fmt.Sprintf("org-%d", x.class))
				if x.class > 13 && x.class != 30 {
					// A longer class than the default, written whole: Set from the default would
					// keep the default's floor (floor_min) and hide the class's older rows.
					superPolicy(t, db, d, org, x.domain, x.class, time.Now(), nil, true)
				} else {
					setClass(t, d, org, x.domain, x.class)
				}
				parent := fmt.Sprintf("%s_r%d", x.table, x.class)
				k := int(x.class)
				var oldLo, oldHi, newAt time.Time
				if x.daily {
					oldLo, oldHi, newAt = dayStartAt(-(k + 1)), dayStartAt(-k), dayStartAt(-(k - 1)).Add(time.Hour)
				} else {
					oldLo, oldHi, newAt = monthStartAt(-(k + 1)), monthStartAt(-k), monthStartAt(-(k - 1)).Add(24*time.Hour)
				}
				old := leafOf(t, db, parent, oldLo, oldHi, x.daily)
				ins := func(at time.Time) {
					if x.daily {
						storetest.Exec(t, db.SuperURL, `INSERT INTO rule_eval_stats (org_id, rclass, hour, rule_id, evals, errors, late, missed, dur_sum_ms, dur_max_ms)
							VALUES ($1, $2, $3, gen_random_uuid(), 1, 0, 0, 0, 1, 1)`, uuid.UUID(org), x.class, at)
					} else {
						insTransition(t, db, org, x.class, at)
					}
				}
				ins(oldLo.Add(time.Hour))
				ins(newAt)
				if n := countIn(t, d, org, x.table); n != 1 {
					t.Errorf("class %d: %d rows visible, want 1 (the one inside the class)", x.class, n)
				}
				rep, err := d.MaintainAlertingPartitions(itestCtx(t))
				if err != nil {
					t.Fatalf("class %d: maintenance %v", x.class, err)
				}
				if rep.Held != 0 || rep.Busy != 0 {
					t.Errorf("class %d: %+v, want nothing held or busy", x.class, rep)
				}
				if storetest.QueryString(t, db.SuperURL, "SELECT (to_regclass('public."+old+"') IS NULL)::text") != "true" {
					t.Errorf("class %d: expired leaf %s kept", x.class, old)
				}
				want := int64(k + 4)
				if x.daily {
					want = int64(k + 8)
				}
				if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM pg_inherits WHERE inhparent = $1::regclass", "public."+parent); n != want {
					t.Errorf("class %d: %d leaves, want %d (from −%d to the horizon)", x.class, n, want, k)
				}
			}
		})
	}
}

// TestRetentionDropTenancy (ENT-020, T11-010): A on 6 and B on 13, each with a row at month −8:
// A sees none, B sees its own, before and after the maintenance.
func TestRetentionDropTenancy(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			setClass(t, d, a, "alert_history", 6)
			setClass(t, d, b, "alert_history", 13)
			leafOf(t, db, "alert_transitions_r6", monthStartAt(-8), monthStartAt(-7), false)
			at := monthStartAt(-8).Add(48 * time.Hour)
			insTransition(t, db, a, 6, at)
			insTransition(t, db, b, 13, at)
			for _, step := range []string{"before", "after"} {
				if step == "after" {
					if _, err := d.MaintainAlertingPartitions(itestCtx(t)); err != nil {
						t.Fatal(err)
					}
				}
				if na, nb := countIn(t, d, a, "alert_transitions"), countIn(t, d, b, "alert_transitions"); na != 0 || nb != 1 {
					t.Errorf("%s the maintenance: A sees %d, B %d; want 0 and 1", step, na, nb)
				}
			}
		})
	}
}
