//go:build itest

package store

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The retention classes' store tests (#641, T11-008, T11-009, T11-010). "A on C" is the
// service's change (setClass: the default row, its lock, the new class and the maintenance in one
// transaction); a staged class (eval_health 90) is written by the superuser (superPolicy).

// monthsAgo is now less n months as Postgres computes it in UTC (the day clamped to the month).
func monthsAgo(now time.Time, n int) time.Time {
	now = now.UTC()
	first := time.Date(now.Year(), now.Month()-time.Month(n), 1, 0, 0, 0, 0, time.UTC)
	last := first.AddDate(0, 1, -1).Day()
	return time.Date(first.Year(), first.Month(), min(now.Day(), last), now.Hour(), now.Minute(), now.Second(), now.Nanosecond(), time.UTC)
}

// monthStartAt is the first instant of month k from now (UTC).
func monthStartAt(k int) time.Time {
	now := time.Now().UTC()
	return time.Date(now.Year(), now.Month()+time.Month(k), 1, 0, 0, 0, 0, time.UTC)
}

// dayStartAt is the first instant of day k from today (UTC).
func dayStartAt(k int) time.Time {
	now := time.Now().UTC()
	return time.Date(now.Year(), now.Month(), now.Day()+k, 0, 0, 0, 0, time.UTC)
}

// setClass changes org's class of domain as retention.Service.Set does, without the audit.
func setClass(t *testing.T, d *Db, org core.OrgID, domain string, class int64) {
	t.Helper()
	if err := setClassErr(itestCtx(t), d, org, domain, class); err != nil {
		t.Fatalf("set %s to %d: %v", domain, class, err)
	}
}

func setClassErr(ctx context.Context, d *Db, org core.OrgID, domain string, class int64) error {
	def := map[string]int64{"alert_history": 13, "eval_health": 30}[domain]
	return d.Tx(ctx, org, func(ctx context.Context, tx *OrgTx) error {
		if err := tx.EnsureRetentionPolicy(ctx, domain, def); err != nil {
			return err
		}
		cur, err := tx.LockRetentionPolicy(ctx, domain)
		if err != nil || cur.Class == class {
			return err
		}
		if _, err := tx.SetRetentionClass(ctx, domain, class, core.LocalPrincipalID); err != nil {
			return err
		}
		_, err = tx.MaintainAlertingPartitions(ctx)
		return err
	})
}

// superPolicy writes org's policy row as the superuser and runs the maintenance.
func superPolicy(t *testing.T, db *storetest.TestDB, d *Db, org core.OrgID, domain string, class int64, changedAt time.Time, floorMin *time.Time, converged bool) {
	t.Helper()
	var conv *time.Time
	if converged {
		conv = &changedAt
	}
	storetest.Exec(t, db.SuperURL, `INSERT INTO retention_policies (org_id, domain, rclass, changed_at, floor_min, converged_at)
		VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (org_id, domain) DO UPDATE SET rclass = EXCLUDED.rclass,
		changed_at = EXCLUDED.changed_at, floor_min = EXCLUDED.floor_min, converged_at = EXCLUDED.converged_at`,
		uuid.UUID(org), domain, class, changedAt, floorMin, conv)
	if _, err := d.MaintainAlertingPartitions(itestCtx(t)); err != nil {
		t.Fatalf("maintenance: %v", err)
	}
}

// leafOf creates, as the superuser, the leaf of parent (a class parent) for [lo, hi) owned by
// pulsus_owner when it is absent, and returns its name.
func leafOf(t *testing.T, db *storetest.TestDB, parent string, lo, hi time.Time, daily bool) string {
	t.Helper()
	name := parent + "_" + lo.Format("2006_01")
	if daily {
		name = parent + "_" + lo.Format("2006_01_02")
	}
	if storetest.QueryString(t, db.SuperURL, "SELECT (to_regclass('public."+name+"') IS NULL)::text") == "true" {
		storetest.Exec(t, db.SuperURL, "CREATE TABLE public."+name+" PARTITION OF public."+parent+" FOR VALUES FROM ('"+
			lo.Format(time.RFC3339)+"') TO ('"+hi.Format(time.RFC3339)+"')")
		storetest.Exec(t, db.SuperURL, "ALTER TABLE public."+name+" OWNER TO pulsus_owner")
	}
	return name
}

// classParent creates the class parent <table>_r<class> as the superuser (owned by pulsus_owner)
// when it is absent: a class no policy uses any more.
func classParent(t *testing.T, db *storetest.TestDB, table string, class int64, col string) string {
	t.Helper()
	name := fmt.Sprintf("%s_r%d", table, class)
	if storetest.QueryString(t, db.SuperURL, "SELECT (to_regclass('public."+name+"') IS NULL)::text") == "true" {
		storetest.Exec(t, db.SuperURL, fmt.Sprintf("CREATE TABLE public.%s PARTITION OF public.%s FOR VALUES IN (%d) PARTITION BY RANGE (%s)", name, table, class, col))
		storetest.Exec(t, db.SuperURL, "ALTER TABLE public."+name+" OWNER TO pulsus_owner")
	}
	return name
}

// insTransition inserts one transition of org (superuser) and returns its id.
func insTransition(t *testing.T, db *storetest.TestDB, org core.OrgID, class int64, at time.Time) uuid.UUID {
	t.Helper()
	id := uuid.New()
	storetest.Exec(t, db.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state,
		to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
		VALUES ($1, $2, $3, $4, gen_random_uuid(), 1, '\x0102030405060708', 'state', 'normal', 'firing', $3, 0, 0, 'SEV2',
		gen_random_uuid(), '{}', 1, 'ok')`, uuid.UUID(org), class, at, id)
	return id
}

// insDelivery inserts one decision row of org (superuser), of job when not nil.
func insDelivery(t *testing.T, db *storetest.TestDB, org core.OrgID, class int64, at time.Time, job *uuid.UUID) {
	t.Helper()
	storetest.Exec(t, db.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, attempt,
		status, fencing, job_id) VALUES ($1, $2, $3, gen_random_uuid(), '\x00', 'default', '{default}', 0, 'expired', 1, $4)`,
		uuid.UUID(org), class, at, job)
}

// insJobLog inserts a job log row of org (superuser).
func insJobLog(t *testing.T, db *storetest.TestDB, org core.OrgID, class int64, at time.Time, job uuid.UUID) {
	t.Helper()
	storetest.Exec(t, db.SuperURL, `INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid,
		integration_kind, route_id, reason, alerts, truncated, outcome, attempts, frozen_at)
		VALUES ($1, $2, $3, $4, gen_random_uuid(), 'hook', 'webhook', 'default', 'first', 2, 0, 'delivered', 1, $3)`,
		uuid.UUID(org), class, at, job)
}

// insMember inserts one alert notification of org (superuser) with labels hash byte h.
func insMember(t *testing.T, db *storetest.TestDB, org core.OrgID, class int64, at time.Time, job, rule uuid.UUID, h byte) {
	t.Helper()
	storetest.Exec(t, db.SuperURL, `INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
		VALUES ($1, $2, $3, $4, $5, $6, $3, 'firing', 'firing')`, uuid.UUID(org), class, at, job, rule, []byte{h, 2, 3, 4, 5, 6, 7, 8})
}

// classCount counts org's rows of table in class (superuser, every row).
func classCount(t *testing.T, db *storetest.TestDB, org core.OrgID, table string, class int64) int64 {
	t.Helper()
	return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM "+table+" WHERE org_id = $1 AND rclass = $2", uuid.UUID(org), class)
}

// converge runs one converge batch of unit for org.
func converge(t *testing.T, d *Db, org core.OrgID, unit string, lim int) (int64, int64, bool) {
	t.Helper()
	var p, m int64
	var rem bool
	if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		var err error
		p, m, rem, err = tx.ConvergeRetention(ctx, unit, lim)
		return err
	}); err != nil {
		t.Fatalf("converge %s: %v", unit, err)
	}
	return p, m, rem
}

// TestRetentionBind (T11-009, T11-010): Tx binds the organisation's class and floor of each
// domain, or the default class's without a policy.
func TestRetentionBind(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			setClass(t, d, a, "alert_history", 6)
			superPolicy(t, db, d, a, "eval_health", 90, time.Now(), nil, true)
			check := func(org core.OrgID, history, health int64, historyFloor, healthFloor time.Time) {
				t.Helper()
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					for _, x := range []struct {
						domain string
						class  int64
						floor  time.Time
					}{{"alert_history", history, historyFloor}, {"eval_health", health, healthFloor}} {
						cls, err := tx.QueryIntForTest(ctx, "SELECT current_setting('pulsus.rclass."+x.domain+"')::bigint")
						if err != nil {
							return err
						}
						us, err := tx.QueryIntForTest(ctx, "SELECT (extract(epoch FROM current_setting('pulsus.floor."+x.domain+"')::timestamptz) * 1000000)::bigint")
						if err != nil {
							return err
						}
						got := time.UnixMicro(us)
						if cls != x.class || got.Sub(x.floor).Abs() > time.Second {
							t.Errorf("%s: class %d floor %v, want %d and %v ± 1 s", x.domain, cls, got, x.class, x.floor)
						}
					}
					return nil
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			now := time.Now().UTC()
			check(a, 6, 90, monthsAgo(now, 6), now.AddDate(0, 0, -90))
			check(b, 13, 30, monthsAgo(now, 13), now.AddDate(0, 0, -30))
		})
	}
}

// TestRetentionStamp (T11-009): every insert path stamps the organisation's class: transitions,
// deliveries, the job log and its members (alert_history 6), stats (eval_health 90).
func TestRetentionStamp(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			setClass(t, d, a, "alert_history", 6)
			superPolicy(t, db, d, a, "eval_health", 90, time.Now(), nil, true)
			rule := insertRule(t, db, a, "r-1")
			writeBatch(t, d, a, rule, time.Now().UTC())
			cp := seedContactPoint(t, d, a, "cp-1")
			job := enqueue(t, d, a, cp, 1)[0]
			err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
				if err := tx.InsertDeliveryDecision(ctx, DeliveryAttempt{JobID: job, Status: "expired", RouteID: "default", RoutePath: []string{"default"},
					ContactPointID: cp, Fencing: 1}); err != nil {
					return err
				}
				return tx.FreezeMembership(ctx, job, FrozenJob{IntegrationKind: "webhook", RouteID: "default", Reason: "first", Alerts: 1,
					Members: []FrozenMember{{Rule: rule, LabelsHash: [8]byte{1}, StartsAt: time.Now(), SentAs: "firing", AlertState: "firing"}}})
			})
			if err != nil {
				t.Fatal(err)
			}
			for table, want := range map[string]string{"alert_transitions": "6", "notification_deliveries": "6", "notification_job_log": "6",
				"alert_notifications": "6", "rule_eval_stats": "90"} {
				got := storetest.QueryString(t, db.SuperURL, "SELECT coalesce(string_agg(DISTINCT rclass::text, ','), '') FROM "+table+" WHERE org_id = $1", uuid.UUID(a))
				if got != want {
					t.Errorf("%s classes %q, want %s", table, got, want)
				}
			}
		})
	}
}

// TestRetentionPolicyFloorRLS (T11-010, ENT-020): after a change to 6 months, a transaction with
// the previous release's 13-month session floor still sees nothing older than 6 months; the
// session floor is an index condition, the policy floor one InitPlan per statement (never a call
// per row), and the leaves below it return nothing.
func TestRetentionPolicyFloorRLS(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			setClass(t, d, a, "alert_history", 13)
			insTransition(t, db, a, 13, monthStartAt(-8).Add(48*time.Hour))
			insTransition(t, db, a, 13, monthStartAt(-2).Add(48*time.Hour))
			setClass(t, d, a, "alert_history", 6)
			conn, err := pgx.Connect(itestCtx(t), db.AppURL)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conn.Close(context.Background()) }()
			tx, err := conn.Begin(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(context.Background()) }()
			old := monthsAgo(time.Now(), 13).Format("2006-01-02T15:04:05.000000Z07:00")
			if _, err := tx.Exec(itestCtx(t), "SELECT set_config('pulsus.org_id', $1, true), set_config('pulsus.floor.audit', $2, true), "+
				"set_config('pulsus.floor.alert_history', $2, true)", a.String(), old); err != nil {
				t.Fatal(err)
			}
			var n int64
			if err := tx.QueryRow(itestCtx(t), "SELECT count(*) FROM alert_transitions").Scan(&n); err != nil || n != 1 {
				t.Fatalf("rows seen with the 13-month session floor = %d, %v; want 1 (the policy floor hides month −8)", n, err)
			}
			rows, err := tx.Query(itestCtx(t), `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF)
				SELECT at, id FROM alert_transitions WHERE org_id = $1 AND rule_id = $2 AND at >= $3 AND at < $4 ORDER BY at DESC LIMIT 100`,
				a.String(), uuid.New(), monthStartAt(-13), time.Now().Add(time.Hour))
			if err != nil {
				t.Fatal(err)
			}
			lines, err := pgx.CollectRows(rows, pgx.RowTo[string])
			if err != nil {
				t.Fatal(err)
			}
			plan := strings.Join(lines, "\n")
			// The session floor is an index condition; the policy floor is one InitPlan per statement,
			// compared as a parameter, never a function call per row.
			if k := strings.Count(plan, "InitPlan"); k != 1 {
				t.Errorf("%d InitPlans, want 1:\n%s", k, plan)
			}
			if !regexp.MustCompile(`Index Cond: .*pulsus\.floor\.alert_history`).MatchString(plan) {
				t.Errorf("the session floor is not an index condition:\n%s", plan)
			}
			for _, fn := range []string{"pulsus_policy_floor", "pulsus_retention_floor", "retention_policies"} {
				for _, l := range lines {
					if (strings.Contains(l, "Filter") || strings.Contains(l, "Index Cond")) && strings.Contains(l, fn) {
						t.Errorf("per-row or per-scan call of %s: %s", fn, l)
					}
				}
			}
			// A session floor below the policy's (as here) keeps those leaves: the policy floor
			// filters them, so they return nothing.
			floor := monthsAgo(time.Now(), 6)
			for k := -13; k <= 3; k++ {
				lo := monthStartAt(k)
				if !lo.AddDate(0, 1, 0).Before(floor) {
					continue
				}
				leaf := "alert_transitions_r13_" + lo.Format("2006_01")
				for _, l := range lines {
					if strings.Contains(l, " on "+leaf) && !strings.Contains(l, "never executed") && !strings.Contains(l, "actual rows=0 ") {
						t.Errorf("leaf %s below the policy floor returned rows: %s", leaf, l)
					}
				}
			}
		})
	}
}

// TestRetentionClassParentCollision (T11-021): a relation planted where a class parent belongs
// fails the maintenance with PD001.
func TestRetentionClassParentCollision(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			storetest.Exec(t, db.SuperURL, "CREATE TABLE public.alert_transitions_r6 (x int)")
			storetest.Exec(t, db.SuperURL, "INSERT INTO retention_policies (org_id, domain, rclass, changed_at) VALUES ($1, 'alert_history', 6, now())", uuid.UUID(a))
			if _, err := d.MaintainAlertingPartitions(itestCtx(t)); storetest.Code(err) != "PD001" {
				t.Errorf("maintenance with a planted alert_transitions_r6 = %v, want SQLSTATE PD001", err)
			}
		})
	}
}

// heldFixture is TestRetentionHoldVsInsert's and TestRetentionHeldBeyondSevenDays's policy: A
// changed from 6 to 37 three months ago, floor_min 9 months back, not converged; the class-6
// parent and its leaf of month −8.
func heldFixture(t *testing.T, db *storetest.TestDB, d *Db, a core.OrgID) string {
	t.Helper()
	now := time.Now()
	fm := monthsAgo(now, 9)
	superPolicy(t, db, d, a, "alert_history", 37, monthsAgo(now, 3), &fm, false)
	parent := classParent(t, db, "alert_transitions", 6, "at")
	return leafOf(t, db, parent, monthStartAt(-8), monthStartAt(-7), false)
}

// TestRetentionHoldVsInsert (T11-008): a class-6 insert in flight into an expired leaf that
// another class's organisation still needs is waited for and keeps the leaf (held); one held past
// the 5 s lock timeout leaves the leaf busy. The row survives both.
func TestRetentionHoldVsInsert(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			leaf := heldFixture(t, db, d, a)
			for _, hold := range []time.Duration{time.Second, 6 * time.Second} {
				conn, err := pgx.Connect(itestCtx(t), db.AppURL)
				if err != nil {
					t.Fatal(err)
				}
				tx, err := conn.Begin(itestCtx(t))
				if err != nil {
					t.Fatal(err)
				}
				if _, err := tx.Exec(itestCtx(t), "SELECT set_config('pulsus.org_id', $1, true)", a.String()); err != nil {
					t.Fatal(err)
				}
				if _, err := tx.Exec(itestCtx(t), `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind,
					from_state, to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
					VALUES ($1, 6, $2, gen_random_uuid(), gen_random_uuid(), 1, '\x0102030405060708', 'state', 'normal', 'firing', $2, 0, 0,
					'SEV2', gen_random_uuid(), '{}', 1, 'ok')`, a.String(), monthStartAt(-8).Add(48*time.Hour)); err != nil {
					t.Fatal(err)
				}
				type res struct {
					rep PartitionReport
					err error
				}
				done := make(chan res, 1)
				go func() {
					rep, err := d.MaintainAlertingPartitions(context.Background())
					done <- res{rep, err}
				}()
				time.Sleep(hold)
				if err := tx.Commit(itestCtx(t)); err != nil {
					t.Fatal(err)
				}
				_ = conn.Close(context.Background())
				r := <-done
				switch {
				case r.err != nil:
					t.Errorf("hold %v: maintenance %v", hold, r.err)
				case hold < 5*time.Second && (r.rep.Held != 1 || r.rep.Busy != 0):
					t.Errorf("hold %v: %+v, want held 1 busy 0", hold, r.rep)
				case hold > 5*time.Second && r.rep.Busy != 1:
					t.Errorf("hold %v: %+v, want busy 1", hold, r.rep)
				}
				if storetest.QueryString(t, db.SuperURL, "SELECT (to_regclass('public."+leaf+"') IS NOT NULL)::text") != "true" {
					t.Fatalf("hold %v: leaf %s dropped", hold, leaf)
				}
			}
			if n := classCount(t, db, a, "alert_transitions", 6); n != 2 {
				t.Errorf("%d class-6 rows, want both inserts", n)
			}
		})
	}
}

// TestRetentionConvergeStatsMerge (T11-009): a moved stats row merges into the current class's
// row of its hour (counters add, maximum kept, missed ranges appended); the current hour stays.
func TestRetentionConvergeStatsMerge(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			superPolicy(t, db, d, a, "eval_health", 90, time.Now(), nil, false)
			rule := uuid.New()
			hour := time.Now().UTC().Truncate(time.Hour).Add(-5 * time.Hour)
			ins := func(class int64, h time.Time, evals, max int, ranges string) {
				storetest.Exec(t, db.SuperURL, `INSERT INTO rule_eval_stats (org_id, rclass, hour, rule_id, evals, errors, late, missed, missed_ranges,
					dur_sum_ms, dur_max_ms) VALUES ($1, $2, $3, $4, $5, 0, 0, 0, $6, 10, $7)`, uuid.UUID(a), class, h, rule, evals, ranges, max)
			}
			ins(30, hour, 2, 7, `[{"n":1}]`)
			ins(90, hour, 3, 9, `[{"n":2}]`)
			ins(30, time.Now().UTC().Truncate(time.Hour), 1, 1, `[]`)
			_, moved, rem := converge(t, d, a, "rule_eval_stats", 10000)
			if moved != 1 || !rem {
				t.Errorf("moved %d remaining %v, want 1 and true (the current hour)", moved, rem)
			}
			got := storetest.QueryString(t, db.SuperURL, `SELECT string_agg(rclass || ':' || evals || ':' || dur_max_ms || ':' || dur_sum_ms || ':' || missed_ranges::text, ' ' ORDER BY hour)
				FROM rule_eval_stats WHERE org_id = $1`, uuid.UUID(a))
			if want := `90:5:9:20:[{"n": 2}, {"n": 1}] 30:1:1:10:[]`; got != want {
				t.Errorf("stats %q, want %q", got, want)
			}
		})
	}
}

// TestRetentionConvergeLiveJob (T11-010): a live job's delivery and log rows stay in their class
// and the policy does not converge; once the job is done they move and it converges.
func TestRetentionConvergeLiveJob(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			cp := seedContactPoint(t, d, a, "cp-1")
			job := enqueue(t, d, a, cp, 1)[0]
			at := time.Now().UTC().Add(-time.Hour)
			insDelivery(t, db, a, 13, at, &job)
			insJobLog(t, db, a, 13, at, job)
			setClass(t, d, a, "alert_history", 6)
			changed := pgTimeOf(t, db, a)
			units := []string{"alert_transitions", "notification_deliveries", "notification_jobs"}
			run := func() bool {
				for _, u := range units {
					for {
						if p, m, _ := converge(t, d, a, u, 10); p+m == 0 {
							break
						}
					}
				}
				var marked bool
				if err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
					var err error
					_, marked, err = tx.MarkRetentionConverged(ctx, "alert_history", changed, units)
					return err
				}); err != nil {
					t.Fatal(err)
				}
				return marked
			}
			if run() || classCount(t, db, a, "notification_deliveries", 13) != 1 || classCount(t, db, a, "notification_job_log", 13) != 1 {
				t.Fatal("a live job's rows moved, or the policy converged")
			}
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET status = 'delivered', done_at = now() WHERE id = $1", job)
			if !run() || classCount(t, db, a, "notification_deliveries", 6) != 1 || classCount(t, db, a, "notification_job_log", 6) != 1 {
				t.Error("a finished job's rows did not move, or the policy did not converge")
			}
		})
	}
}

// pgTimeOf reads org's alert_history policy changed_at.
func pgTimeOf(t *testing.T, db *storetest.TestDB, org core.OrgID) time.Time {
	t.Helper()
	us := storetest.QueryInt(t, db.SuperURL, "SELECT (extract(epoch FROM changed_at) * 1000000)::bigint FROM retention_policies WHERE org_id = $1 AND domain = 'alert_history'", uuid.UUID(org))
	return time.UnixMicro(us)
}

// TestRetentionConvergeTenancy (ENT-020, T11-003): converging A never touches B; the function
// needs a bound organisation; the app role still cannot delete history.
func TestRetentionConvergeTenancy(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			for _, o := range []core.OrgID{a, b} {
				insTransition(t, db, o, 13, monthStartAt(-2).Add(time.Hour))
				insTransition(t, db, o, 13, monthStartAt(-10).Add(time.Hour))
			}
			setClass(t, d, a, "alert_history", 6)
			converge(t, d, a, "alert_transitions", 100)
			if classCount(t, db, a, "alert_transitions", 13) != 0 || classCount(t, db, a, "alert_transitions", 6) != 1 {
				t.Error("A did not converge")
			}
			if classCount(t, db, b, "alert_transitions", 13) != 2 {
				t.Error("B's rows changed")
			}
			if code := storetest.ExecCode(t, db.AppURL, "SELECT * FROM pulsus_retention_converge('alert_transitions', 10)"); code != "22023" {
				t.Errorf("converge without an organisation = %q, want 22023", code)
			}
			if code := storetest.OrgExecCode(t, db.AppURL, uuid.UUID(b), "DELETE FROM alert_transitions"); code != "42501" {
				t.Errorf("app DELETE = %q, want 42501", code)
			}
		})
	}
}

// TestRetentionJobLogTriggerAnyClass (T11-009): the job log trigger keeps a class-6 log row
// current.
func TestRetentionJobLogTriggerAnyClass(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			setClass(t, d, a, "alert_history", 6)
			cp := seedContactPoint(t, d, a, "cp-1")
			job := enqueue(t, d, a, cp, 1)[0]
			freeze(t, d, a, job, uuid.New())
			if err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
				return tx.ExecForTest(ctx, "UPDATE delivery_jobs SET status = 'delivered', attempt = 1, done_at = now() WHERE id = $1", job)
			}); err != nil {
				t.Fatal(err)
			}
			got := storetest.QueryString(t, db.SuperURL, "SELECT rclass || ' ' || outcome || ' ' || (finished_at IS NOT NULL) FROM notification_job_log WHERE job_id = $1", job)
			if got != "6 delivered true" {
				t.Errorf("log row %q, want 6 delivered true", got)
			}
		})
	}
}

// freeze freezes job of org with one member of rule.
func freeze(t *testing.T, d *Db, org core.OrgID, job, rule uuid.UUID) {
	t.Helper()
	if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		return tx.FreezeMembership(ctx, job, FrozenJob{IntegrationKind: "webhook", RouteID: "default", Reason: "first", Alerts: 1,
			Members: []FrozenMember{{Rule: rule, LabelsHash: [8]byte{1}, StartsAt: time.Now(), SentAs: "firing", AlertState: "firing"}}})
	}); err != nil {
		t.Fatal(err)
	}
}

// TestFreezeJobLogOncePerJob (T11-009): a job frozen again after a class change keeps its one
// log row.
func TestFreezeJobLogOncePerJob(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			cp := seedContactPoint(t, d, a, "cp-1")
			job := enqueue(t, d, a, cp, 1)[0]
			rule := uuid.New()
			freeze(t, d, a, job, rule)
			setClass(t, d, a, "alert_history", 6)
			freeze(t, d, a, job, rule)
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM notification_job_log WHERE job_id = $1", job); n != 1 {
				t.Errorf("%d log rows, want 1", n)
			}
		})
	}
}

// TestRetentionHistoryReadsAcrossClasses (ALR-084): converging the notification jobs one job per
// batch keeps each job's log row and members in one class after every batch, the notifications
// read lists every job with its log fields throughout, and a member without a log row moves alone.
func TestRetentionHistoryReadsAcrossClasses(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			rule := uuid.New()
			var jobs []uuid.UUID
			for i := range 3 {
				job := uuid.New()
				at := time.Now().UTC().Add(-time.Duration(i+1) * 24 * time.Hour)
				insJobLog(t, db, a, 13, at, job)
				insMember(t, db, a, 13, at, job, rule, 1)
				insMember(t, db, a, 13, at, job, rule, 2)
				jobs = append(jobs, job)
			}
			orphan := uuid.New()
			insMember(t, db, a, 13, time.Now().UTC().Add(-96*time.Hour), orphan, rule, 3)
			setClass(t, d, a, "alert_history", 6)
			check := func(step string) {
				t.Helper()
				for _, j := range jobs {
					if n := storetest.QueryInt(t, db.SuperURL, `SELECT count(DISTINCT rclass) FROM (SELECT rclass FROM notification_job_log WHERE job_id = $1
						UNION ALL SELECT rclass FROM alert_notifications WHERE job_id = $1) x`, j); n != 1 {
						t.Errorf("%s: job %s in %d classes, want 1", step, j, n)
					}
				}
				var recs []NotificationRecord
				if err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
					var err error
					recs, err = tx.Notifications(ctx, NotificationFilter{Rule: rule, From: time.Now().AddDate(0, 0, -30), To: time.Now().Add(time.Hour),
						Before: NotificationPos{At: time.Now().Add(2 * time.Hour), Job: uuid.Max, LabelsHash: []byte{0xff}, StartsAt: time.Now().Add(2 * time.Hour)}, Limit: 100})
					return err
				}); err != nil {
					t.Fatal(err)
				}
				seen := map[uuid.UUID]int{}
				for _, r := range recs {
					if r.Reason != "first" {
						t.Errorf("%s: record of job %s without its log fields: %+v", step, r.Job, r)
					}
					seen[r.Job]++
				}
				for _, j := range jobs {
					if seen[j] != 2 {
						t.Errorf("%s: job %s listed %d times, want 2", step, j, seen[j])
					}
				}
			}
			check("before")
			for i := 0; ; i++ {
				p, m, _ := converge(t, d, a, "notification_jobs", 1)
				if p+m == 0 {
					break
				}
				check(fmt.Sprintf("batch %d", i+1))
				if i > 10 {
					t.Fatal("no end")
				}
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_notifications WHERE job_id = $1 AND rclass = 6", orphan); n != 1 {
				t.Errorf("orphan member in class 6: %d, want 1", n)
			}
			if classCount(t, db, a, "alert_notifications", 13)+classCount(t, db, a, "notification_job_log", 13) != 0 {
				t.Error("rows left in class 13")
			}
		})
	}
}

// TestConvergeProgressVersion (T11-010): a policy change waits for an in-flight converge batch
// (the policy row's lock); the batch's clean progress is recorded under the old version, never
// counts for the new one, and the next visit records the new one.
func TestConvergeProgressVersion(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			setClass(t, d, a, "alert_history", 6)
			inBatch, release := make(chan struct{}), make(chan struct{})
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				err := d.Tx(context.Background(), a, func(ctx context.Context, tx *OrgTx) error {
					if _, _, _, err := tx.ConvergeRetention(ctx, "alert_transitions", 10); err != nil {
						return err
					}
					close(inBatch)
					<-release
					return nil
				})
				if err != nil {
					t.Error(err)
				}
			}()
			<-inBatch
			setDone := make(chan struct{})
			var setErr error
			go func() { defer close(setDone); setErr = setClassErr(context.Background(), d, a, "alert_history", 25) }()
			select {
			case <-setDone:
				t.Fatal("the change did not wait for the batch")
			case <-time.After(500 * time.Millisecond):
			}
			close(release)
			wg.Wait()
			<-setDone
			if setErr != nil {
				t.Fatal(setErr)
			}
			stale := `SELECT (w.changed_at <> p.changed_at)::text FROM retention_progress w JOIN retention_policies p USING (org_id, domain)
				WHERE w.org_id = $1 AND w.tbl = 'alert_transitions'`
			if got := storetest.QueryString(t, db.SuperURL, stale, uuid.UUID(a)); got != "true" {
				t.Errorf("progress under the new version: stale %s, want true", got)
			}
			units := []string{"alert_transitions"}
			mark := func() bool {
				var marked bool
				if err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
					var err error
					_, marked, err = tx.MarkRetentionConverged(ctx, "alert_history", pgTimeOf(t, db, a), units)
					return err
				}); err != nil {
					t.Fatal(err)
				}
				return marked
			}
			if mark() {
				t.Error("marked converged on the old version's progress")
			}
			converge(t, d, a, "alert_transitions", 10)
			if got := storetest.QueryString(t, db.SuperURL, stale, uuid.UUID(a)); got != "false" {
				t.Errorf("after the next visit: stale %s, want false", got)
			}
		})
	}
}

// floorCase is one history table for the policy-floor regression tests: its domain and time
// column, and how to insert one row of org in a class at a time (superuser).
type floorCase struct {
	table, domain, col string
	ins                func(t *testing.T, db *storetest.TestDB, org core.OrgID, class int64, at time.Time)
}

var floorCases = []floorCase{
	{"alert_transitions", "alert_history", "at", func(t *testing.T, db *storetest.TestDB, org core.OrgID, class int64, at time.Time) {
		insTransition(t, db, org, class, at)
	}},
	{"notification_deliveries", "alert_history", "at", func(t *testing.T, db *storetest.TestDB, org core.OrgID, class int64, at time.Time) {
		insDelivery(t, db, org, class, at, nil)
	}},
	{"notification_job_log", "alert_history", "at", func(t *testing.T, db *storetest.TestDB, org core.OrgID, class int64, at time.Time) {
		insJobLog(t, db, org, class, at, uuid.New())
	}},
	{"alert_notifications", "alert_history", "at", func(t *testing.T, db *storetest.TestDB, org core.OrgID, class int64, at time.Time) {
		insMember(t, db, org, class, at, uuid.New(), uuid.New(), 1)
	}},
	{"rule_eval_stats", "eval_health", "hour", func(t *testing.T, db *storetest.TestDB, org core.OrgID, class int64, at time.Time) {
		storetest.Exec(t, db.SuperURL, `INSERT INTO rule_eval_stats (org_id, rclass, hour, rule_id, evals, errors, late, missed, dur_sum_ms, dur_max_ms)
			VALUES ($1, $2, $3, gen_random_uuid(), 1, 0, 0, 0, 1, 1)`, uuid.UUID(org), class, at)
	}},
}

// floorFixture gives org, for c's domain, a row below and a row above the floor of a shorter
// class (alert_history: months −8 and −2 under 13 → 6; eval_health: days −60 and −10 under 90 →
// 30), in the longer class, with its leaves. It returns the longer and shorter class and the
// floor a previous release would bind for the longer one.
func floorFixture(t *testing.T, db *storetest.TestDB, d *Db, org core.OrgID, c floorCase) (long, short int64, old time.Time) {
	t.Helper()
	if c.domain == "alert_history" {
		c.ins(t, db, org, 13, monthStartAt(-8).Add(48*time.Hour))
		c.ins(t, db, org, 13, monthStartAt(-2).Add(48*time.Hour))
		return 13, 6, monthsAgo(time.Now(), 13)
	}
	superPolicy(t, db, d, org, "eval_health", 90, time.Now(), nil, true)
	c.ins(t, db, org, 90, dayStartAt(-60).Add(time.Hour))
	c.ins(t, db, org, 90, dayStartAt(-10).Add(time.Hour))
	return 90, 30, time.Now().UTC().AddDate(0, 0, -90)
}

// TestRetentionPolicyFloorNotSessionLowered (T11-010, review r1 #1 and r2 #3): for every history
// table and evaluation health, a session that sets a class and an older floor by hand still reads
// nothing below the organisation's committed policy floor.
func TestRetentionPolicyFloorNotSessionLowered(t *testing.T) {
	for _, cl := range storetest.Clusters(t) {
		t.Run(cl.Name, func(t *testing.T) {
			db := migrated(t, cl)
			d := openApp(t, db)
			for _, c := range floorCases {
				org := newOrg(t, db, "org-"+c.table)
				long, short, old := floorFixture(t, db, d, org, c)
				storetest.Exec(t, db.SuperURL, "INSERT INTO retention_policies (org_id, domain, rclass, changed_at) VALUES ($1, $2, $3, now()) "+
					"ON CONFLICT (org_id, domain) DO UPDATE SET rclass = EXCLUDED.rclass", uuid.UUID(org), c.domain, short)
				conn, err := pgx.Connect(itestCtx(t), db.AppURL)
				if err != nil {
					t.Fatal(err)
				}
				tx, err := conn.Begin(itestCtx(t))
				if err != nil {
					t.Fatal(err)
				}
				if _, err := tx.Exec(itestCtx(t), "SELECT set_config('pulsus.org_id', $1, true), set_config('pulsus.rclass.'||$2, $3, true), "+
					"set_config('pulsus.floor.'||$2, $4, true)", org.String(), c.domain, fmt.Sprint(long),
					old.Format("2006-01-02T15:04:05.000000Z07:00")); err != nil {
					t.Fatal(err)
				}
				var n int64
				if err := tx.QueryRow(itestCtx(t), "SELECT count(*) FROM "+c.table).Scan(&n); err != nil || n != 1 {
					t.Errorf("%s: rows seen with class %d and its floor set by hand = %d, %v; want 1 (the policy floor of %d hides the older)",
						c.table, long, n, err, short)
				}
				_ = tx.Rollback(context.Background())
				_ = conn.Close(context.Background())
			}
		})
	}
}

// TestRetentionPolicyFloorConcurrentChange (T11-010, review r1 #1 and r2 #3): for every history
// table and evaluation health, a bound READ COMMITTED transaction's next statement after a shorter
// policy commits hides the rows newly below it.
func TestRetentionPolicyFloorConcurrentChange(t *testing.T) {
	for _, cl := range storetest.Clusters(t) {
		t.Run(cl.Name, func(t *testing.T) {
			db := migrated(t, cl)
			d := openApp(t, db)
			for _, c := range floorCases {
				org := newOrg(t, db, "org-"+c.table)
				_, short, _ := floorFixture(t, db, d, org, c)
				var before, after int64
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					var err error
					if before, err = tx.QueryIntForTest(ctx, "SELECT count(*) FROM "+c.table); err != nil {
						return err
					}
					// The change commits on another connection (the rows stay in their class).
					storetest.Exec(t, db.SuperURL, "INSERT INTO retention_policies (org_id, domain, rclass, changed_at) VALUES ($1, $2, $3, now()) "+
						"ON CONFLICT (org_id, domain) DO UPDATE SET rclass = EXCLUDED.rclass", uuid.UUID(org), c.domain, short)
					after, err = tx.QueryIntForTest(ctx, "SELECT count(*) FROM "+c.table)
					return err
				})
				if err != nil || before != 2 || after != 1 {
					t.Errorf("%s: rows seen before and after a concurrent change to %d = %d, %d, %v; want 2 and 1", c.table, short, before, after, err)
				}
			}
		})
	}
}

// TestRetentionPolicyOnEveryPartition (T11-010, review r2 #2): every class parent and leaf of the
// history tables, those migrate kept and those a class change creates, carries the committed
// policy floor in its org_isolation policy.
func TestRetentionPolicyOnEveryPartition(t *testing.T) {
	for _, cl := range storetest.Clusters(t) {
		t.Run(cl.Name, func(t *testing.T) {
			db := migrated(t, cl)
			d := openApp(t, db)
			check := func(step string) {
				t.Helper()
				rows := storetest.QueryRows(t, db.SuperURL, `SELECT p.relid::regclass::text,
					coalesce((SELECT pg_get_expr(po.polqual, po.polrelid) FROM pg_policy po WHERE po.polrelid = p.relid AND po.polname = 'org_isolation'), '')
					FROM unnest(ARRAY['alert_transitions', 'notification_deliveries', 'notification_job_log', 'alert_notifications', 'rule_eval_stats']) AS t(tbl),
					LATERAL pg_partition_tree(('public.' || t.tbl)::regclass) p ORDER BY 1`)
				if len(rows) < 5+5+4*17+38 {
					t.Fatalf("%s: %d history relations, want every parent, class parent and leaf", step, len(rows))
				}
				for _, r := range rows {
					if !strings.Contains(r[1], ">=|") || !strings.Contains(r[1], "pulsus_policy_floor") || !strings.Contains(r[1], "pulsus_floor") {
						t.Errorf("%s: %s org_isolation %q, want both floors", step, r[0], r[1])
					}
				}
			}
			check("after migrate")
			a := newOrg(t, db, "org-a")
			setClass(t, d, a, "alert_history", 6)
			superPolicy(t, db, d, a, "eval_health", 90, time.Now(), nil, true)
			if storetest.QueryString(t, db.SuperURL, "SELECT (to_regclass('public.alert_transitions_r6') IS NOT NULL AND to_regclass('public.rule_eval_stats_r90') IS NOT NULL)::text") != "true" {
				t.Fatal("the new class parents were not created")
			}
			check("after a class change")
		})
	}
}

// TestBindOrgFailureFailsTx (review r3 #4): on the current schema, a pulsus_bind_org that is
// missing or raises (42883 included) fails the transaction before fn runs; nothing falls back to
// the default classes.
func TestBindOrgFailureFailsTx(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			run := func(step string) {
				t.Helper()
				ran := false
				err := d.Tx(itestCtx(t), a, func(context.Context, *OrgTx) error { ran = true; return nil })
				if storetest.Code(err) != "42883" || ran {
					t.Errorf("%s: Tx = %v (SQLSTATE %q), fn ran %v; want 42883 and fn not run", step, err, storetest.Code(err), ran)
				}
			}
			storetest.Exec(t, db.SuperURL, `CREATE OR REPLACE FUNCTION public.pulsus_bind_org(org uuid, audit_floor timestamptz, caps text, viewer text) RETURNS void
				LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'inner' USING ERRCODE = '42883'; END $$`)
			run("raising 42883")
			storetest.Exec(t, db.SuperURL, "DROP FUNCTION public.pulsus_bind_org(uuid, timestamptz, text, text)")
			run("missing")
		})
	}
}

// insCarry inserts one carry of org (superuser) at at.
func insCarry(t *testing.T, db *storetest.TestDB, org core.OrgID, class int64, at time.Time) {
	t.Helper()
	storetest.Exec(t, db.SuperURL, `INSERT INTO alert_transition_carries (org_id, rclass, at, id, rule_id, rule_version, labels_hash, reason, state,
		state_since, flags, data_status, fired_at, severity, labels, tenant_binding_id, acked_by, acked_at, fencing)
		VALUES ($1, $2, $3, gen_random_uuid(), gen_random_uuid(), 1, '\x0102030405060708', 'interval', 'firing', $3, 0, 'ok', $3, 'SEV2', '{}',
		gen_random_uuid(), gen_random_uuid(), $3, 1)`, uuid.UUID(org), class, at)
}

// TestConvergeCarries (#666 §3.4, T11-010): the carries are a converge unit of alert_history. 13 →
// 25 moves every carry (and every transition with its state_since, fired_at and resolved_at) into
// class 25; 25 → 6 then purges those older than 6 months and moves the rest.
func TestConvergeCarries(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			now := time.Now().UTC()
			ats := []time.Time{monthsAgo(now, 9), monthsAgo(now, 2), now.Add(-time.Hour)}
			for _, at := range ats {
				insCarry(t, db, a, 13, at)
				id := insTransition(t, db, a, 13, at)
				storetest.Exec(t, db.SuperURL, "UPDATE alert_transitions SET state_since = at, fired_at = at, resolved_at = at + interval '1 minute' WHERE id = $1", id)
			}
			drain := func(unit string) (purged, moved int64) {
				for i := 0; ; i++ {
					p, m, _ := converge(t, d, a, unit, 1)
					purged, moved = purged+p, moved+m
					if p+m == 0 {
						return
					}
					if i > 10 {
						t.Fatalf("%s: no end", unit)
					}
				}
			}
			setClass(t, d, a, "alert_history", 25)
			if p, m := drain("alert_transition_carries"); p != 0 || m != 3 {
				t.Errorf("13 → 25 carries: purged %d moved %d, want 0 and 3", p, m)
			}
			if p, m := drain("alert_transitions"); p != 0 || m != 3 {
				t.Errorf("13 → 25 transitions: purged %d moved %d, want 0 and 3", p, m)
			}
			if n := classCount(t, db, a, "alert_transition_carries", 25); n != 3 {
				t.Errorf("%d carries in class 25, want 3", n)
			}
			if n := storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM alert_transitions WHERE org_id = $1 AND rclass = 25 AND state_since = at
				AND fired_at = at AND resolved_at = at + interval '1 minute'`, uuid.UUID(a)); n != 3 {
				t.Errorf("%d moved transitions with their timers, want 3", n)
			}
			if n := storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM alert_transition_carries WHERE org_id = $1 AND acked_by IS NOT NULL
				AND acked_at = at AND fired_at = at`, uuid.UUID(a)); n != 3 {
				t.Errorf("%d moved carries with their ack and timers, want 3", n)
			}
			setClass(t, d, a, "alert_history", 6)
			if p, m := drain("alert_transition_carries"); p != 1 || m != 2 {
				t.Errorf("25 → 6 carries: purged %d moved %d, want 1 and 2", p, m)
			}
			if n := classCount(t, db, a, "alert_transition_carries", 6); n != 2 {
				t.Errorf("%d carries in class 6, want 2", n)
			}
			var units []string
			for _, r := range storetest.QueryRows(t, db.SuperURL, "SELECT tbl FROM pulsus_retention_pending() WHERE org_id = $1 AND domain = 'alert_history' ORDER BY tbl", uuid.UUID(a)) {
				units = append(units, r[0])
			}
			if !slices.Contains(units, "alert_transition_carries") {
				t.Errorf("converge units %v, want alert_transition_carries", units)
			}
		})
	}
}

// TestPruneReplayHours (#666 §3.3): the prune deletes the hours older than the alert history floor
// less 3 days; the coverage start and the later hours stay.
func TestPruneReplayHours(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			floor := monthsAgo(time.Now(), 13)
			old, kept := floor.Add(-4*24*time.Hour).Truncate(time.Hour), floor.Add(-2*24*time.Hour).Truncate(time.Hour)
			storetest.Exec(t, db.SuperURL, "INSERT INTO alert_replay_coverage (org_id, since) VALUES ($1, $2)", uuid.UUID(a), old)
			storetest.Exec(t, db.SuperURL, "INSERT INTO alert_replay_hours (org_id, hour) VALUES ($1, $2), ($1, $3), ($1, date_trunc('hour', now()))",
				uuid.UUID(a), old, kept)
			// The leader's record keeps the first coverage start.
			hour := time.Now().UTC().Truncate(time.Hour)
			if err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
				rule := uuid.New()
				return tx.recordReplayHours(ctx, core.EvalBatch{Marks: []core.EvalMark{{Rule: rule, At: hour.Add(time.Minute)}}, ReplayHours: []time.Time{hour}},
					map[uuid.UUID]bool{rule: true})
			}); err != nil {
				t.Fatal(err)
			}
			var n int64
			if err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
				var err error
				n, err = tx.PruneReplayHours(ctx)
				return err
			}); err != nil {
				t.Fatal(err)
			}
			if n != 1 {
				t.Errorf("pruned %d, want 1", n)
			}
			if got := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_replay_hours WHERE org_id = $1", uuid.UUID(a)); got != 2 {
				t.Errorf("%d hours left, want 2", got)
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT (since = $2)::text FROM alert_replay_coverage WHERE org_id = $1", uuid.UUID(a), old); got != "true" {
				t.Errorf("coverage start moved (%s), want kept", got)
			}
		})
	}
}
