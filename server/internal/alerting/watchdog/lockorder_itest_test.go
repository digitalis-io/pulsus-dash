//go:build itest

package watchdog

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The watchdog and the save of a contact point with OAuth2 or a client certificate (#817): the save
// locks the contact point and then its waiting jobs, and so does the watchdog.

// overdueMeta leaves the fallback with a meta job that no worker took within its lifetime: the next
// pass locks it to expire it, and then queues the next one for the same contact point.
func (e *henv) overdueMeta(t *testing.T, w *Watchdog) {
	t.Helper()
	e.pass(t, w)
	if n := e.pendingMeta(t); n != 1 {
		t.Fatalf("%d meta jobs pending, want 1", n)
	}
	e.exec(t, "UPDATE delivery_jobs SET expires_at = now() - interval '1 minute' WHERE org_id = $1 AND done_at IS NULL", uuid.UUID(e.org))
}

// authSave runs the locking statements of a save that gives the contact point's hook OAuth2, in the
// save's order; between runs once the contact point is locked. The result comes when it has committed.
func (e *henv) authSave(t *testing.T, uid string, between func(context.Context, *store.OrgTx) error) <-chan error {
	done := make(chan error, 1)
	ctx := itestCtx(t)
	go func() {
		done <- e.db.Tx(ctx, e.org, func(ctx context.Context, tx *store.OrgTx) error {
			row, err := tx.LockContactPoint(ctx, uid)
			if err != nil {
				return err
			}
			if err := between(ctx, tx); err != nil {
				return err
			}
			_, err = tx.HideAuthJobs(ctx, row.ID, []string{"hook"})
			return err
		})
	}()
	return done
}

func nothing(context.Context, *store.OrgTx) error { return nil }

// blocked waits until a transaction of the test's database waits for a lock.
func (e *henv) blocked(t *testing.T, what string) {
	t.Helper()
	waitFor(t, 5*time.Second, what+" to wait for a lock", func() bool {
		return e.n(t, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") > 0
	})
}

// TestWatchdogAndSave (#817): a save that begins while a pass holds the fallback's job, and a pass that
// begins while a save holds the fallback, both commit, and the pass queues the next notification.
func TestWatchdogAndSave(t *testing.T) {
	setup := func(t *testing.T, c storetest.Cluster) (*henv, *Watchdog, string) {
		e := newEnv(t, c)
		_, uid := e.fallback(t, "fb", newRecv(t))
		e.lagRule(t, "lag")
		w := e.watchdog(t)
		e.overdueMeta(t, w)
		return e, w, uid
	}
	check := func(t *testing.T, e *henv, pass, save <-chan error) {
		t.Helper()
		if err := <-pass; err != nil {
			t.Errorf("the pass: %v", err)
		}
		if err := <-save; err != nil {
			t.Errorf("the save: %v", err)
		}
		jobs := e.metaJobs(t)
		if len(jobs) != 2 || jobs[0].Status != "expired" || jobs[1].Status != "pending" {
			t.Errorf("meta jobs %+v, want the overdue one expired and the next one pending", jobs)
		}
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name+"/pass first", func(t *testing.T) {
			e, w, uid := setup(t, c)
			reached, release := make(chan struct{}), make(chan struct{})
			w.hooks.afterInput = func(context.Context, core.OrgID) {
				close(reached)
				<-release
			}
			ctx, pass := itestCtx(t), make(chan error, 1)
			go func() { pass <- w.Pass(ctx) }()
			<-reached
			save := e.authSave(t, uid, nothing)
			e.blocked(t, "the save")
			close(release)
			check(t, e, pass, save)
		})
		t.Run(c.Name+"/save first", func(t *testing.T) {
			e, w, uid := setup(t, c)
			locked, release := make(chan struct{}), make(chan struct{})
			save := e.authSave(t, uid, func(ctx context.Context, tx *store.OrgTx) error {
				close(locked)
				<-release
				return nil
			})
			<-locked
			ctx, pass := itestCtx(t), make(chan error, 1)
			go func() { pass <- w.Pass(ctx) }()
			e.blocked(t, "the pass")
			close(release)
			check(t, e, pass, save)
		})
	}
}

// TestWatchdogFallbackMoved (#817): the fallback moves to another contact point while a pass waits for
// it. The same pass goes to the new one: the wait costs no more than the move itself.
func TestWatchdogFallbackMoved(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			cpA, uidA := e.fallback(t, "a", newRecv(t))
			cpB, uidB := e.cp(t, "b", newRecv(t).URL+"/b", 10)
			e.lagRule(t, "lag")
			w := e.watchdog(t)
			e.overdueMeta(t, w)
			locked, release := make(chan struct{}), make(chan struct{})
			move := e.authSave(t, uidA, func(ctx context.Context, tx *store.OrgTx) error {
				close(locked)
				<-release
				const flag = "UPDATE contact_points SET is_fallback = $2, version = version + 1 WHERE org_id = pulsus_org() AND id = $1"
				if err := tx.ExecForTest(ctx, flag, cpA, false); err != nil {
					return err
				}
				return tx.ExecForTest(ctx, flag, cpB, true)
			})
			<-locked
			ctx, pass := itestCtx(t), make(chan error, 1)
			go func() { pass <- w.Pass(ctx) }()
			e.blocked(t, "the pass")
			close(release)
			if err := <-move; err != nil {
				t.Errorf("the move: %v", err)
			}
			if err := <-pass; err != nil {
				t.Errorf("the pass: %v", err)
			}
			jobs := e.metaJobs(t)
			if len(jobs) != 2 || jobs[1].CP != uidB || jobs[1].N.Reason != ReasonFirst {
				t.Errorf("meta jobs %+v, want a first notification for the new fallback", jobs)
			}
		})
	}
}

// TestWatchdogFallbackKeepsMoving (#817): each try of a visit finds another fallback than the one it
// could lock. The visit gives up after the third, having written nothing, and the next pass is due.
func TestWatchdogFallbackKeepsMoving(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			cpA, _ := e.fallback(t, "a", newRecv(t))
			cpB, uidB := e.cp(t, "b", newRecv(t).URL+"/b", 10)
			e.lagRule(t, "lag")
			w := e.watchdog(t)
			e.overdueMeta(t, w)
			e.setFallback(t, cpA, false)
			checked := e.q(t, "SELECT checked_at::text FROM pipeline_notify_state WHERE org_id = $1", uuid.UUID(e.org))
			tries := 0
			w.hooks.atLock = func(before bool) {
				if before {
					tries++
				}
				e.setFallback(t, cpB, !before)
			}
			if err := w.Pass(itestCtx(t)); !errors.Is(err, errFallbackMoved) || tries != visitTries {
				t.Errorf("the pass: %v after %d tries, want errFallbackMoved after %d", err, tries, visitTries)
			}
			if jobs := e.metaJobs(t); len(jobs) != 1 || jobs[0].Status != "pending" {
				t.Errorf("meta jobs %+v, want the overdue one as it was", jobs)
			}
			if at := e.q(t, "SELECT checked_at::text FROM pipeline_notify_state WHERE org_id = $1", uuid.UUID(e.org)); at != checked {
				t.Errorf("checked at %s, want still %s", at, checked)
			}
			w.hooks.atLock = nil
			e.pass(t, w)
			if jobs := e.metaJobs(t); len(jobs) != 2 || jobs[1].CP != uidB {
				t.Errorf("meta jobs %+v after the next pass, want one for the new fallback", jobs)
			}
		})
	}
}
