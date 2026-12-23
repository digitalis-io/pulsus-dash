//go:build itest

package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The leader's guard and its renewal judge the lease by the time at which they hold its row, not by
// the start of their transaction (#832). A fenced transaction has 2 s, so the leases here are short.

// guardEnv is a migrated database, a store on it and a table that the fenced writes insert into.
type guardEnv struct {
	db    *storetest.TestDB
	d     *Db
	org   core.OrgID
	super *storetest.Session
	pause func() // runs between BEGIN and the named statement; set before the call under test
}

func newGuardEnv(t *testing.T, c storetest.Cluster, statement string) *guardEnv {
	t.Helper()
	db := migrated(t, c)
	storetest.Exec(t, db.SuperURL, "CREATE TABLE guard_probe (n int NOT NULL)")
	storetest.Exec(t, db.SuperURL, "GRANT SELECT, INSERT ON guard_probe TO pulsus_app")
	e := &guardEnv{db: db, super: storetest.OpenSession(t, db.SuperURL)}
	d, err := OpenPausingForTest(itestCtx(t), db.AppURL, 4, statement, func() {
		if p := e.pause; p != nil {
			e.pause = nil
			p()
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(d.Close)
	st, err := d.InstallState(itestCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	e.d, e.org = d, st.BootstrapOrg
	return e
}

// acquire makes a new holder the leader for ttl.
func (e *guardEnv) acquire(t *testing.T, conn *LeaseConn, ttl time.Duration) core.Fence {
	t.Helper()
	h := uuid.New()
	r, err := conn.TryAcquire(itestCtx(t), core.JobAlertingLeader, h, ttl)
	if err != nil || !r.Acquired {
		t.Fatalf("acquire: %+v, %v", r, err)
	}
	return core.Fence{JobKey: core.JobAlertingLeader, Holder: h, Token: r.Row.Fencing}
}

// write is one fenced write of a row; ran is whether the guard let it reach its work.
func (e *guardEnv) write(t *testing.T, f core.Fence) (ran bool, err error) {
	t.Helper()
	err = e.d.FencedTx(itestCtx(t), e.org, f, func(ctx context.Context, tx *OrgTx) error {
		ran = true
		return tx.ExecForTest(ctx, "INSERT INTO guard_probe VALUES (1)")
	})
	return ran, err
}

func (e *guardEnv) rows() string { return e.super.String("SELECT count(*)::text FROM guard_probe") }

// untilExpired waits until the committed lease has run out by the database's clock.
func (e *guardEnv) untilExpired() {
	for e.super.String("SELECT (expires_at < clock_timestamp())::text FROM job_leases WHERE job_key = 'alerting/leader'") != "true" {
		time.Sleep(10 * time.Millisecond)
	}
}

// hold opens a transaction as the superuser and runs sql in it, which locks the lease's row.
func (e *guardEnv) hold(t *testing.T, sql string) pgx.Tx {
	t.Helper()
	conn, err := pgx.Connect(itestCtx(t), e.db.SuperURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	tx, err := conn.Begin(itestCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(itestCtx(t), sql); err != nil {
		t.Fatal(err)
	}
	return tx
}

// untilWaiting waits until a backend of the database waits for a lock, at most 1 s: a guard that is
// refused at once never does.
func (e *guardEnv) untilWaiting() {
	for end := time.Now().Add(time.Second); time.Now().Before(end) && e.super.String("SELECT count(*)::text FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") == "0"; {
		time.Sleep(5 * time.Millisecond)
	}
}

func eachGuard(t *testing.T, statement string, f func(t *testing.T, e *guardEnv, conn *LeaseConn)) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGuardEnv(t, c, statement)
			conn, err := e.d.OpenLeaseConn(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			f(t, e, conn)
		})
	}
}

// TestGuardAfterPause: a leader that was paused between BEGIN and the guard until its lease had run
// out writes nothing, though no other leader has taken over; a pause within the lease does no harm.
func TestGuardAfterPause(t *testing.T) {
	eachGuard(t, "GuardLease", func(t *testing.T, e *guardEnv, conn *LeaseConn) {
		f := e.acquire(t, conn, 1200*time.Millisecond)
		e.pause = e.untilExpired
		if ran, err := e.write(t, f); !errors.Is(err, core.ErrFenced) || ran || e.rows() != "0" {
			t.Errorf("a write whose guard ran after the expiry: %v, its work ran %v, %s rows; want ErrFenced and no work", err, ran, e.rows())
		}
		f = e.acquire(t, conn, 10*time.Second)
		e.pause = func() { time.Sleep(500 * time.Millisecond) }
		if ran, err := e.write(t, f); err != nil || !ran || e.rows() != "1" {
			t.Errorf("a write paused within its lease: %v, its work ran %v, %s rows; want it written", err, ran, e.rows())
		}
	})
}

// TestGuardWaitsPastExpiry: the guard waits for the lease's row until after the expiry, and the row
// is unchanged then (the other transaction rolled back): refused. PostgreSQL does not evaluate the
// conditions of a statement again after such a wait.
func TestGuardWaitsPastExpiry(t *testing.T) {
	eachGuard(t, "GuardLease", func(t *testing.T, e *guardEnv, conn *LeaseConn) {
		f := e.acquire(t, conn, 1200*time.Millisecond)
		other := e.hold(t, "SELECT 1 FROM job_leases WHERE job_key = 'alerting/leader' FOR NO KEY UPDATE")
		done := make(chan struct{})
		go func() {
			defer close(done)
			e.untilWaiting()
			e.untilExpired()
			_ = other.Rollback(context.Background())
		}()
		ran, err := e.write(t, f)
		<-done
		if !errors.Is(err, core.ErrFenced) || ran {
			t.Errorf("a write whose guard waited past the expiry: %v, its work ran %v; want ErrFenced and no work", err, ran)
		}
	})
}

// TestGuardWaitsForRenewal: a renewal under way when the old expiry passes counts once it commits: a
// healthy leader is not refused.
func TestGuardWaitsForRenewal(t *testing.T) {
	eachGuard(t, "GuardLease", func(t *testing.T, e *guardEnv, conn *LeaseConn) {
		f := e.acquire(t, conn, 1200*time.Millisecond)
		renewal := e.hold(t, "UPDATE job_leases SET expires_at = now() + interval '15 seconds' WHERE job_key = 'alerting/leader'")
		// The committed expiry passes first: the guard runs after it, and waits.
		expired := make(chan struct{})
		e.pause = func() { e.untilExpired(); close(expired) }
		done := make(chan struct{})
		go func() {
			defer close(done)
			<-expired
			e.untilWaiting()
			_ = renewal.Commit(context.Background())
		}()
		ran, err := e.write(t, f)
		<-done
		if err != nil || !ran || e.rows() != "1" {
			t.Errorf("a write whose guard waited for the renewal: %v, its work ran %v, %s rows; want it written", err, ran, e.rows())
		}
	})
}

// TestRenewAfterPause: a renewal that was paused past the expiry does not bring the lease back. In
// between, others may have taken the leader for gone (#771), and the guard would pass again.
func TestRenewAfterPause(t *testing.T) {
	eachGuard(t, "RenewLease", func(t *testing.T, e *guardEnv, conn *LeaseConn) {
		f := e.acquire(t, conn, 1200*time.Millisecond)
		e.pause = e.untilExpired
		if _, _, ok, err := conn.Renew(itestCtx(t), f, 15*time.Second); ok || err != nil {
			t.Errorf("a renewal after the expiry: %v, %v; want no row", ok, err)
		}
		f = e.acquire(t, conn, 10*time.Second)
		e.pause = func() { time.Sleep(500 * time.Millisecond) }
		if _, _, ok, err := conn.Renew(itestCtx(t), f, 15*time.Second); !ok || err != nil {
			t.Errorf("a renewal paused within the lease: %v, %v; want it renewed", ok, err)
		}
	})
}
