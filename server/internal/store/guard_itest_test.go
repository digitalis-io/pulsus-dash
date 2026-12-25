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

// untilWaiting waits until a backend of the database waits for a lock, at most 1 s, and reports whether
// one did: a guard that is refused at once never does.
func (e *guardEnv) untilWaiting() bool {
	for end := time.Now().Add(time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if e.super.String("SELECT count(*)::text FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") != "0" {
			return true
		}
	}
	return false
}

// endWhen ends the other transaction in the background: once a statement waits for its lock, and then
// has returned. The channel reports whether a statement waited.
func (e *guardEnv) endWhen(then func(), end func(context.Context) error) <-chan bool {
	waited := make(chan bool, 1)
	go func() {
		w := e.untilWaiting()
		then()
		_ = end(context.Background())
		waited <- w
	}()
	return waited
}

const lockLease = "SELECT 1 FROM job_leases WHERE job_key = 'alerting/leader' "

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
		waited := e.endWhen(e.untilExpired, e.hold(t, lockLease+"FOR NO KEY UPDATE").Rollback)
		ran, err := e.write(t, f)
		if !<-waited {
			t.Fatal("the guard did not wait for the row")
		}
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
		waited := make(chan bool, 1)
		go func() {
			<-expired
			w := e.untilWaiting()
			_ = renewal.Commit(context.Background())
			waited <- w
		}()
		ran, err := e.write(t, f)
		if !<-waited {
			t.Error("the guard did not wait for the renewal")
		}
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

// TestRenewWaitsForRow: a renewal waits for the lease's row, behind a fenced write (FOR SHARE) or the
// delete of a contact point (FOR NO KEY UPDATE). When the lease has run out by then, it stays so, and
// the old token's next write is refused. Within the lease it is renewed, also when the other
// transaction changed the row.
func TestRenewWaitsForRow(t *testing.T) {
	eachGuard(t, "RenewLease", func(t *testing.T, e *guardEnv, conn *LeaseConn) {
		renew := func(f core.Fence, waited <-chan bool) bool {
			t.Helper()
			_, _, ok, err := conn.Renew(itestCtx(t), f, 15*time.Second)
			if err != nil {
				t.Fatalf("renew: %v", err)
			}
			if !<-waited {
				t.Fatal("the renewal did not wait for the row")
			}
			return ok
		}
		for _, lock := range []string{"FOR SHARE", "FOR NO KEY UPDATE"} {
			f := e.acquire(t, conn, 1200*time.Millisecond)
			if renew(f, e.endWhen(e.untilExpired, e.hold(t, lockLease+lock).Rollback)) {
				t.Errorf("behind %s: a renewal that waited past the expiry brought the lease back", lock)
				storetest.Exec(t, e.db.SuperURL, "UPDATE job_leases SET expires_at = '-infinity' WHERE job_key = 'alerting/leader'")
				continue
			}
			if ran, err := e.write(t, f); !errors.Is(err, core.ErrFenced) || ran {
				t.Errorf("behind %s: the old token's next write: %v, its work ran %v; want ErrFenced", lock, err, ran)
			}
		}
		short := func() { time.Sleep(200 * time.Millisecond) }
		for _, sql := range []string{lockLease + "FOR SHARE", "UPDATE job_leases SET vacant_since = vacant_since WHERE job_key = 'alerting/leader'"} {
			f := e.acquire(t, conn, 10*time.Second)
			if !renew(f, e.endWhen(short, e.hold(t, sql).Commit)) {
				t.Errorf("%s: a renewal that waited within the lease was refused", sql)
			}
			storetest.Exec(t, e.db.SuperURL, "UPDATE job_leases SET expires_at = '-infinity' WHERE job_key = 'alerting/leader'")
		}
	})
}

// untilFree waits until the lease's row can be locked, at most 5 s, and reports whether it could.
func (e *guardEnv) untilFree(t *testing.T) bool {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		if storetest.ExecCode(t, e.db.SuperURL, lockLease+"FOR NO KEY UPDATE NOWAIT") == "" {
			return true
		}
	}
	return false
}

// takeOver opens a transaction in which another holder takes the lease, for a minute.
func (e *guardEnv) takeOver(t *testing.T) pgx.Tx {
	t.Helper()
	return e.hold(t, "UPDATE job_leases SET holder = gen_random_uuid(), fencing = fencing + 1, expires_at = now() + interval '1 minute' WHERE job_key = 'alerting/leader'")
}

// TestStalledGuardLetsGo: a process that stands still right after its guard holds the lease's row for
// about 2 s and no longer: the guard itself sets the server's limits, also when it refuses (#848). A
// refused guard has locked the row when the lease ran out after BEGIN, and when it waited for a takeover.
func TestStalledGuardLetsGo(t *testing.T) {
	eachGuard(t, "GuardLease", func(t *testing.T, e *guardEnv, conn *LeaseConn) {
		stalled := func(name string, f core.Fence, want error) {
			t.Helper()
			free := false
			ctx := PauseAfterForTest(itestCtx(t), func() { free = e.untilFree(t) })
			err := e.d.FencedTx(ctx, e.org, f, func(context.Context, *OrgTx) error { return nil })
			if err == nil || (want != nil && !errors.Is(err, want)) {
				t.Errorf("%s: the stalled write returned %v", name, err)
			}
			if !free {
				t.Errorf("%s: the stalled guard still held the row after 5 s", name)
			}
			storetest.Exec(t, e.db.SuperURL, "UPDATE job_leases SET expires_at = '-infinity' WHERE job_key = 'alerting/leader'")
		}
		stalled("passed", e.acquire(t, conn, time.Minute), nil)
		f := e.acquire(t, conn, 1200*time.Millisecond)
		e.pause = e.untilExpired
		stalled("ran out after BEGIN", f, core.ErrFenced)
		f = e.acquire(t, conn, time.Minute)
		waited := e.endWhen(func() {}, e.takeOver(t).Commit)
		stalled("waited for a takeover", f, core.ErrFenced)
		if !<-waited {
			t.Error("the guard did not wait for the takeover")
		}
	})
}

// TestStalledRenewalLetsGo (#848): a process that stands still between a renewal and its COMMIT holds the
// lease's row for about 2 s and no longer, whether the lease was renewed or the renewal refused. The
// connection is opened again for the next renewal.
func TestStalledRenewalLetsGo(t *testing.T) {
	eachGuard(t, "RenewLease", func(t *testing.T, e *guardEnv, conn *LeaseConn) {
		stalled := func(name string, f core.Fence) {
			t.Helper()
			free := false
			conn.SetLeaseHooks(func() { free = e.untilFree(t) }, nil)
			_, _, ok, err := conn.Renew(itestCtx(t), f, 15*time.Second)
			conn.SetLeaseHooks(nil, nil)
			if ok || err == nil {
				t.Errorf("%s: the stalled renewal returned %v, %v; want an error", name, ok, err)
			}
			if !free {
				t.Errorf("%s: the stalled renewal still held the row after 5 s", name)
			}
		}
		f := e.acquire(t, conn, time.Minute)
		stalled("renewed", f)
		if _, _, ok, err := conn.Renew(itestCtx(t), f, 1200*time.Millisecond); !ok || err != nil {
			t.Fatalf("the renewal after a stalled one: %v, %v; want it renewed", ok, err)
		}
		e.pause = e.untilExpired
		stalled("ran out after BEGIN", f)
		f = e.acquire(t, conn, time.Minute)
		waited := e.endWhen(func() {}, e.takeOver(t).Commit)
		stalled("waited for a takeover", f)
		if !<-waited {
			t.Error("the renewal did not wait for the takeover")
		}
	})
}

// TestStalledReleaseLetsGo (#848): a process that stands still between a release or a yield and its COMMIT
// holds the lease's row for about 2 s and no longer, also when it released nothing: it has locked the row
// when it waited for a takeover.
func TestStalledReleaseLetsGo(t *testing.T) {
	for statement, call := range map[string]func(ctx context.Context, d *Db, f core.Fence) (bool, error){
		"ReleaseLease": func(ctx context.Context, d *Db, f core.Fence) (bool, error) {
			return d.Release(ctx, f.JobKey, f.Holder)
		},
		"YieldLease": func(ctx context.Context, d *Db, f core.Fence) (bool, error) {
			return d.YieldLease(ctx, f, uuid.New(), 15*time.Second)
		},
	} {
		t.Run(statement, func(t *testing.T) {
			eachGuard(t, statement, func(t *testing.T, e *guardEnv, conn *LeaseConn) {
				stalled := func(name string, f core.Fence) {
					t.Helper()
					free := false
					ok, err := call(PauseAfterForTest(itestCtx(t), func() { free = e.untilFree(t) }), e.d, f)
					if ok || err == nil {
						t.Errorf("%s: the stalled call returned %v, %v; want an error", name, ok, err)
					}
					if !free {
						t.Errorf("%s: the stalled call still held the row after 5 s", name)
					}
				}
				f := e.acquire(t, conn, time.Minute)
				stalled("gave it up", f)
				waited := e.endWhen(func() {}, e.takeOver(t).Commit)
				stalled("waited for a takeover", f)
				if !<-waited {
					t.Error("the call did not wait for the takeover")
				}
			})
		})
	}
}
