//go:build itest

package store

import (
	"context"
	"crypto/sha256"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestOrderSeqFollowsLockOrder (#754, plan review r2 #2): two transactions enqueue a job of one
// order lane. The first starts earlier (its created_at, now(), is earlier) but takes the lane's
// lock after the second committed: its order_seq is the larger, so the lane follows the lock
// order, not the start order. A job without an order key gets no order_seq. The lane's state then
// reads the newer job and an earlier job in flight.
func TestOrderSeqFollowsLockOrder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-o")
			cp := seedContactPoint(t, d, org, "cp-o")
			lane := sha256.Sum256([]byte("lane"))
			job := func(name string, key []byte) NewDeliveryJob {
				j := newJob(cp, name)
				j.OrderKey = key
				return j
			}
			early, late := job("early", lane[:]), job("late", lane[:])
			started, second := make(chan struct{}), make(chan struct{})
			errs := make(chan error, 1)
			go func() {
				errs <- d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					if _, err := tx.ClockNow(ctx); err != nil { // the transaction has started: now() is fixed
						return err
					}
					close(started)
					<-second
					if err := tx.LockOrderLane(ctx, lane[:]); err != nil {
						return err
					}
					_, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{early})
					return err
				})
			}()
			<-started
			time.Sleep(50 * time.Millisecond)
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				if err := tx.LockOrderLane(ctx, lane[:]); err != nil {
					return err
				}
				_, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{late, job("unordered", nil)})
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			close(second)
			if err := <-errs; err != nil {
				t.Fatal(err)
			}
			if storetest.QueryInt(t, db.SuperURL, `SELECT (e.created_at < l.created_at)::int FROM delivery_jobs e, delivery_jobs l
				WHERE e.id = $1 AND l.id = $2`, early.ID, late.ID) != 1 {
				t.Fatal("the early transaction's job is not the earlier created_at")
			}
			if storetest.QueryInt(t, db.SuperURL, `SELECT (e.order_seq > l.order_seq)::int FROM delivery_jobs e, delivery_jobs l
				WHERE e.id = $1 AND l.id = $2`, early.ID, late.ID) != 1 {
				t.Error("order_seq: want the later lock holder's job after the earlier one's, whatever their start")
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND order_seq IS NOT NULL AND order_key IS NULL",
				uuid.UUID(org)); n != 0 {
				t.Errorf("%d unordered jobs with an order_seq", n)
			}
			var ln OrderLane
			err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET claim_expires_at = now() + interval '1 minute' WHERE id = $1", late.ID)
				seq := int64(storetest.QueryInt(t, db.SuperURL, "SELECT order_seq FROM delivery_jobs WHERE id = $1", late.ID))
				ln, err = tx.OrderLaneState(ctx, lane[:], seq)
				return err
			})
			if err != nil || !ln.Newer || ln.InFlightUntil != nil {
				t.Errorf("lane at the late job: %+v, %v; want a newer job and none earlier in flight", ln, err)
			}
			err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				seq := int64(storetest.QueryInt(t, db.SuperURL, "SELECT order_seq FROM delivery_jobs WHERE id = $1", early.ID))
				ln, err = tx.OrderLaneState(ctx, lane[:], seq)
				return err
			})
			if err != nil || ln.Newer || ln.InFlightUntil == nil {
				t.Errorf("lane at the early job: %+v, %v; want no newer job and the late one in flight", ln, err)
			}
		})
	}
}
