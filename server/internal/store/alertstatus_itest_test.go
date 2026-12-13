//go:build itest

package store

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestAlertingStatusSnapshot (#580, T16-039, T19-019, T11-003): the lease (null leader until a
// live lease), the live members only, the synchronous-standby flag, and the requesting
// organisation's evaluation, outbox, delivery and contact-point health; another organisation's
// rows never count.
func TestAlertingStatusSnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")

			st, err := d.AlertingStatus(itestCtx(t), a)
			if err != nil {
				t.Fatal(err)
			}
			if st.Lease.Live || st.Lease.Fencing != 0 || st.Now.IsZero() {
				t.Errorf("fresh lease %+v now %v, want not live, token 0, a Postgres now", st.Lease, st.Now)
			}
			if len(st.Members) != 0 || st.SyncStandby || st.Evaluation.Rules != 0 || st.Outbox.Pending != 0 ||
				st.Delivery.Pending != 0 || len(st.ContactPoints) != 0 {
				t.Errorf("fresh status %+v, want empty", st)
			}

			// Lease and members.
			holder := uuid.New()
			storetest.Exec(t, db.SuperURL, "UPDATE job_leases SET holder = $1, fencing = 3, acquired_at = now(), expires_at = now() + interval '1 minute' WHERE job_key = 'alerting/leader'", holder)
			live, stale := core.Member{Instance: holder, Name: "host-a", Version: "1.0.0", Roles: []string{"all"}, StartedAt: time.Now()},
				core.Member{Instance: uuid.New(), Name: "host-b", Version: "1.0.0", Roles: []string{"all"}, StartedAt: time.Now()}
			for _, m := range []core.Member{live, stale} {
				if err := d.Heartbeat(itestCtx(t), m); err != nil {
					t.Fatal(err)
				}
			}
			storetest.Exec(t, db.SuperURL, "UPDATE members SET heartbeat = now() - interval '1 minute' WHERE instance = $1", stale.Instance)

			// Organisation A: a-1 evaluated with one instance, one pending event and a stats row with
			// two missed ticks; a-2 paused; a-3 never evaluated; a-4 deleted.
			at := time.Now().UTC().Add(-30 * time.Second).Truncate(time.Millisecond)
			a1 := insertRule(t, db, a, "a-1")
			storetest.Exec(t, db.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", insertRule(t, db, a, "a-2"))
			insertRule(t, db, a, "a-3")
			storetest.Exec(t, db.SuperURL, "UPDATE alert_rules SET deleted_at = now(), last_eval_at = now() - interval '1 day' WHERE id = $1", insertRule(t, db, a, "a-4"))
			writeBatch(t, d, a, a1, at)
			// Organisation B: more of everything, none of it A's.
			writeBatch(t, d, b, insertRule(t, db, b, "b-1"), at)
			insertRule(t, db, b, "b-2")
			insertRule(t, db, b, "b-3")
			cpA := seedContactPoint(t, d, a, "cp-a")
			ids := enqueue(t, d, a, cpA, 3)
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET status = 'delivered', done_at = now() - interval '10 minutes' WHERE id = $1", ids[0])
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET status = 'failed', done_at = now() - interval '5 minutes' WHERE id = $1", ids[1])
			cpB := seedContactPoint(t, d, b, "cp-b")
			enqueue(t, d, b, cpB, 5)
			// cp-a's attempt rows (code review r1 #2): an earlier success, then ongoing retries; an
			// in_flight send, a test send and a success outside the hour do not count. cp-b's
			// failure is B's own.
			for _, r := range []struct {
				cp     uuid.UUID
				ago    string
				status string
			}{{cpA, "2 hours", "delivered"}, {cpA, "40 minutes", "delivered"}, {cpA, "10 minutes", "retrying"},
				{cpA, "1 minute", "retrying"}, {cpA, "5 minutes", "test"}, {cpA, "1 second", "in_flight"}, {cpB, "1 minute", "failed"}} {
				org := a
				if r.cp == cpB {
					org = b
				}
				storetest.Exec(t, db.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path,
					contact_point_id, attempt, status, fencing)
					VALUES ($1, 13, now() - $2::interval, gen_random_uuid(), '\x00', 'default', '{}', $3, 1, $4, 1)`, uuid.UUID(org), r.ago, r.cp, r.status)
			}

			st, err = d.AlertingStatus(itestCtx(t), a)
			if err != nil {
				t.Fatal(err)
			}
			if !st.Lease.Live || st.Lease.Holder != holder || st.Lease.Fencing != 3 || !st.Lease.ExpiresAt.After(st.Now) {
				t.Errorf("lease %+v, want live, held by %v, token 3", st.Lease, holder)
			}
			if len(st.Members) != 1 || st.Members[0].Instance != holder || st.Members[0].Name != "host-a" || st.Members[0].Heartbeat.IsZero() {
				t.Errorf("members %+v, want only the live host-a", st.Members)
			}
			ev := st.Evaluation
			if ev.Rules != 2 || ev.Paused != 1 || ev.NeverEvaluated != 1 || ev.Instances != 1 {
				t.Errorf("evaluation counts %+v, want rules 2, paused 1, never 1, instances 1", ev)
			}
			if !ev.LastEvalAt.Equal(at) || !ev.OldestEvalAt.Equal(at) {
				t.Errorf("last %v oldest %v, want both %v (the deleted rule's older time not counted)", ev.LastEvalAt, ev.OldestEvalAt, at)
			}
			if ev.Evals != 1 || ev.Missed != 2 || ev.Late != 0 || ev.Errors != 0 || ev.Since.IsZero() || ev.Since.After(at) {
				t.Errorf("evaluation window %+v, want 1 eval, 2 missed since before %v", ev, at)
			}
			if st.Outbox.Pending != 1 || st.Outbox.Oldest.IsZero() {
				t.Errorf("outbox %+v, want 1 pending with its time", st.Outbox)
			}
			if st.Delivery.Pending != 1 || st.Delivery.Oldest.IsZero() {
				t.Errorf("delivery %+v, want A's 1 pending job only", st.Delivery)
			}
			if len(st.ContactPoints) != 1 {
				t.Fatalf("contact points %+v, want A's cp-a only", st.ContactPoints)
			}
			cp := st.ContactPoints[0]
			state, ratio, delivered, failed, lastDelivered, lastFailed := core.DeliveryHealth(cp.Outcomes)
			if cp.UID != "cp-a" || cp.Pending != 1 || delivered != 1 || failed != 2 || lastDelivered.IsZero() ||
				!lastFailed.After(lastDelivered) || state != core.HealthFailing || ratio == nil || st.Truncated {
				t.Errorf("cp-a %+v: %s, %d delivered, %d failed; want 1 pending, 1 delivered then 2 retrying: failing", cp, state, delivered, failed)
			}

			sb, err := d.AlertingStatus(itestCtx(t), b)
			if err != nil {
				t.Fatal(err)
			}
			if sb.Evaluation.Rules != 3 || sb.Evaluation.NeverEvaluated != 2 || sb.Evaluation.Instances != 1 || sb.Delivery.Pending != 5 ||
				len(sb.ContactPoints) != 1 || sb.ContactPoints[0].UID != "cp-b" || firstHealth(sb) != core.HealthFailing ||
				sb.Outbox.Pending != 1 {
				t.Errorf("org B status %+v, want its own 3 rules (2 never evaluated), 1 instance, 1 event, 5 jobs, cp-b failing", sb)
			}

			n, sync, err := d.SyncStandby(itestCtx(t))
			if err != nil || n != 1 || sync {
				t.Errorf("SyncStandby = %d, %v, %v; want 1 live member, no synchronous standby", n, sync, err)
			}
		})
	}
}

// writeBatch writes evalBatch for rule at in org through the app role.
func writeBatch(t *testing.T, d *Db, org core.OrgID, rule uuid.UUID, at time.Time) {
	t.Helper()
	if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		_, _, _, err := tx.WriteEvalBatch(ctx, evalBatch(rule, at))
		return err
	}); err != nil {
		t.Fatalf("write batch: %v", err)
	}
}

// TestAlertingStatusUTCHours (#580 code review r1 #3): under a half-hour-offset session time zone
// the window still starts at the previous UTC hour and counts both UTC hour buckets the evaluator
// wrote.
func TestAlertingStatusUTCHours(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			storetest.Exec(t, db.SuperURL, `ALTER DATABASE "`+db.Name+`" SET timezone = 'Asia/Kolkata'`)
			d := openApp(t, db)
			org := newOrg(t, db, "org-tz")
			rule := insertRule(t, db, org, "tz-1")
			cur, err := time.Parse(time.RFC3339, storetest.QueryString(t, db.SuperURL,
				`SELECT to_char(date_trunc('hour', now(), 'UTC') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`))
			if err != nil {
				t.Fatal(err)
			}
			prev := cur.Add(-time.Hour)
			if prev.Day() != cur.Day() { // the previous hour is yesterday's: its daily leaf
				day := prev.Truncate(24 * time.Hour)
				storetest.Exec(t, db.SuperURL, fmt.Sprintf(`CREATE TABLE IF NOT EXISTS rule_eval_stats_r30_%s PARTITION OF rule_eval_stats_r30
					FOR VALUES FROM ('%s') TO ('%s')`, day.Format("2006_01_02"), day.Format(time.RFC3339), day.Add(24*time.Hour).Format(time.RFC3339)))
			}
			for i, h := range []time.Time{prev, cur} {
				storetest.Exec(t, db.SuperURL, `INSERT INTO rule_eval_stats (org_id, rclass, hour, rule_id, evals, errors, late, missed, dur_sum_ms, dur_max_ms)
					VALUES ($1, 30, $2, $3, $4, 1, 1, 1, 0, 0)`, uuid.UUID(org), h, rule, 10*(i+1))
			}
			st, err := d.AlertingStatus(itestCtx(t), org)
			if err != nil {
				t.Fatal(err)
			}
			if !st.Evaluation.Since.Equal(prev) {
				t.Errorf("since %v, want the previous UTC hour %v", st.Evaluation.Since.UTC(), prev)
			}
			if ev := st.Evaluation; ev.Evals != 30 || ev.Errors != 2 || ev.Late != 2 || ev.Missed != 2 {
				t.Errorf("window %+v, want both UTC buckets: 30 evals, 2 errors, 2 late, 2 missed", ev)
			}
		})
	}
}

func firstHealth(st core.AlertingStatus) core.ContactPointHealthState {
	state, _, _, _, _, _ := core.DeliveryHealth(st.ContactPoints[0].Outcomes)
	return state
}

// TestContactPointHealthTestJobs (#580 code review r2 #1): every row of a kind=test job, an unsent
// test's expiry included, stays out of health; an expired notification still counts. The raw
// counts (DeliveryOutcomeCounts) keep both.
func TestContactPointHealthTestJobs(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-tests")
			cp := seedContactPoint(t, d, org, "cp-t")
			ids := enqueue(t, d, org, cp, 3) // notification, test, notification
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET kind = 'test' WHERE id = $1", ids[1])
			row := func(job uuid.UUID, ago, status string) {
				storetest.Exec(t, db.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path,
					contact_point_id, attempt, status, job_id, fencing)
					VALUES ($1, 13, now() - $2::interval, gen_random_uuid(), '\x00', 'default', '{}', $3, 0, $4, $5, 1)`, uuid.UUID(org), ago, cp, status, job)
			}
			health := func() (core.ContactPointHealthState, *float64, int64, int64) {
				st, err := d.AlertingStatus(itestCtx(t), org)
				if err != nil || len(st.ContactPoints) != 1 {
					t.Fatalf("status: %v, %+v", err, st.ContactPoints)
				}
				state, ratio, delivered, failed, _, _ := core.DeliveryHealth(st.ContactPoints[0].Outcomes)
				return state, ratio, delivered, failed
			}
			row(ids[0], "20 minutes", "delivered")
			row(ids[1], "5 minutes", "expired") // the unsent test expired
			if state, ratio, delivered, failed := health(); state != core.HealthHealthy || ratio == nil || *ratio != 1 || delivered != 1 || failed != 0 {
				t.Errorf("delivered notification + expired test: %s ratio %v, %d delivered, %d failed; want healthy, 1, 1, 0", state, ratio, delivered, failed)
			}
			var raw map[string]int64
			if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				var err error
				raw, err = tx.DeliveryOutcomeCounts(ctx, cp, time.Now().Add(-time.Hour))
				return err
			}); err != nil || raw["delivered"] != 1 || raw["expired"] != 1 {
				t.Errorf("raw counts %v (%v), want delivered 1 and the test's expired 1", raw, err)
			}
			row(ids[2], "1 minute", "expired") // an expired notification
			if state, ratio, _, failed := health(); state != core.HealthFailing || ratio == nil || *ratio != 0.5 || failed != 1 {
				t.Errorf("then an expired notification: %s ratio %v, %d failed; want failing, 0.5, 1", state, ratio, failed)
			}
		})
	}
}

// TestStatusEvaluationAcrossClasses (T11-009, T16-039): the status counts this hour's evaluation
// stats of every class (30 and 90 days alike).
func TestStatusEvaluationAcrossClasses(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a := newOrg(t, db, "org-a")
			superPolicy(t, db, d, a, "eval_health", 90, time.Now(), nil, true)
			for _, class := range []int64{30, 90} {
				storetest.Exec(t, db.SuperURL, `INSERT INTO rule_eval_stats (org_id, rclass, hour, rule_id, evals, errors, late, missed, dur_sum_ms, dur_max_ms)
					VALUES ($1, $2, date_trunc('hour', now(), 'UTC'), gen_random_uuid(), 2, 1, 1, 1, 1, 1)`, uuid.UUID(a), class)
			}
			st, err := d.AlertingStatus(itestCtx(t), a)
			if err != nil {
				t.Fatal(err)
			}
			if e := st.Evaluation; e.Evals != 4 || e.Errors != 2 || e.Late != 2 || e.Missed != 2 {
				t.Errorf("evaluation %+v, want 4 evals and 2 errors, late and missed", e)
			}
		})
	}
}
