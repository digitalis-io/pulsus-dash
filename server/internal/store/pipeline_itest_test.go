//go:build itest

package store

import (
	"context"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestIntegrationHealthTrigger (ALR-069, T16-017, plan #577 §3.1): the outcome trigger on
// delivery_jobs, run as the app role, counts consecutive failures (a failed job at any attempt
// count, an expired one only after a send) and logs each outcome once; pruning the jobs loses
// neither; an unsent expiry records nothing; a delivery resets the run.
func TestIntegrationHealthTrigger(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-h")
			cp := seedContactPoint(t, d, org, "cp-h")
			n := 0
			// finish enqueues one job and ends it with status after attempt sends, as the app role.
			finish := func(status string, attempt int) uuid.UUID {
				t.Helper()
				n++
				j := newJob(cp, "health-"+strconv.Itoa(n))
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					if _, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{j}); err != nil {
						return err
					}
					if err := tx.ExecForTest(ctx, "UPDATE delivery_jobs SET attempt = $2 WHERE org_id = pulsus_org() AND id = $1", j.ID, int64(attempt)); err != nil {
						return err
					}
					return tx.ExecForTest(ctx, "UPDATE delivery_jobs SET status = $2, done_at = now() WHERE org_id = pulsus_org() AND id = $1", j.ID, status)
				})
				if err != nil {
					t.Fatalf("finish %s: %v", status, err)
				}
				return j.ID
			}
			// state is the consecutive failures and the verdict over the logged outcomes.
			state := func() (int64, bool, string, int) {
				t.Helper()
				cons := storetest.QueryInt(t, db.SuperURL, `SELECT coalesce((SELECT consecutive_failures FROM pipeline_integration_health
					WHERE org_id = $1 AND contact_point_id = $2 AND integration_uid = 'hook'), -1)`, uuid.UUID(org), cp)
				var outs []core.IntegrationOutcome
				for _, r := range storetest.QueryRows(t, db.SuperURL, `SELECT outcome, (extract(epoch FROM at) * 1000)::bigint::text
					FROM pipeline_integration_outcomes WHERE org_id = $1 AND contact_point_id = $2 AND integration_uid = 'hook'`, uuid.UUID(org), cp) {
					ms, _ := strconv.ParseInt(r[1], 10, 64)
					outs = append(outs, core.IntegrationOutcome{At: time.UnixMilli(ms), Delivered: r[0] == "delivered"})
				}
				failing, why := core.IntegrationVerdict(cons, outs, time.Now())
				return cons, failing, why, len(outs)
			}
			check := func(step string, wantCons int64, wantWhy string, wantOutcomes int) {
				t.Helper()
				cons, failing, why, outs := state()
				if cons != wantCons || why != wantWhy || failing != (wantWhy != "") || outs != wantOutcomes {
					t.Errorf("%s: consecutive %d, verdict %v %q, %d outcomes; want %d, %q, %d", step, cons, failing, why, outs, wantCons, wantWhy, wantOutcomes)
				}
			}
			for range 5 {
				finish("delivered", 1)
			}
			check("5 delivered", 0, "", 5)
			finish("failed", 1)
			check("failed (attempt 1)", 1, "", 6)
			finish("failed", 1)
			check("failed again", 2, "", 7)
			finish("failed", 0) // a permanent failure before any send (a bad secret)
			check("failed (attempt 0)", 3, "consecutive", 8)
			storetest.Exec(t, db.SuperURL, "DELETE FROM delivery_jobs WHERE org_id = $1", uuid.UUID(org))
			check("jobs pruned", 3, "consecutive", 8)
			finish("failed", 1)
			check("failed after the prune", 4, "consecutive", 9)
			finish("expired", 0)
			check("expired unsent", 4, "consecutive", 9)
			finish("delivered", 1)
			check("delivered", 0, "", 10)
			// A test job never counts.
			j := newJob(cp, "a test")
			j.Kind = "test"
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				if _, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{j}); err != nil {
					return err
				}
				return tx.ExecForTest(ctx, "UPDATE delivery_jobs SET status = 'failed', done_at = now() WHERE org_id = pulsus_org() AND id = $1", j.ID)
			})
			if err != nil {
				t.Fatal(err)
			}
			check("a failed test job", 0, "", 10)
		})
	}
}
