//go:build itest

package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// sqlWrite is one statement of a writer beside migrate.
type sqlWrite struct {
	sql  string
	args []any
}

// run runs w in a transaction on a connection of its own, which it returns open.
func (w sqlWrite) run(ctx context.Context, url string) (*pgx.Conn, pgx.Tx, error) {
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		return nil, nil, err
	}
	tx, err := conn.Begin(ctx)
	if err == nil {
		_, err = tx.Exec(ctx, w.sql, w.args...)
	}
	if err != nil {
		_ = conn.Close(context.Background())
		return nil, nil, err
	}
	return conn, tx, nil
}

// TestFollowUpIndexBesideWriter (#851 code review r1 #1): migrate has to build a follow-up index of a
// partitioned table while a transaction that wrote there stays open. Others go on writing meanwhile: none
// waits for much longer than migrate's own short lock timeout. Once that transaction has ended, migrate
// succeeds.
func TestFollowUpIndexBesideWriter(t *testing.T) {
	const open, most = 8 * time.Second, 2500 * time.Millisecond
	org, cp, job := uuid.New(), uuid.New(), uuid.New()
	key := sha256.Sum256([]byte("g"))
	attempt := sqlWrite{`INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id, attempt, status, job_id, fencing)
		VALUES ($1, 13, now(), gen_random_uuid(), $2, 'r', '{}', $3, 1, 'in_flight', $4, 1)`, []any{org, key[:], cp, job}}
	result := sqlWrite{"UPDATE notification_deliveries SET status = 'delivered' WHERE org_id = $1 AND job_id = $2 AND attempt = 1", []any{org, job}}
	// The locks that a write to the table takes.
	lock := sqlWrite{"LOCK TABLE alert_transitions, alert_transitions_r13 IN ROW EXCLUSIVE MODE", nil}
	for _, x := range []struct {
		table   string
		indexes []string
		writes  []sqlWrite
	}{
		{"notification_deliveries", []string{"notification_deliveries_group"}, []sqlWrite{attempt, result}},
		{"alert_transitions", []string{"alert_transitions_open", "alert_transitions_rule"}, []sqlWrite{lock}},
	} {
		t.Run(x.table, func(t *testing.T) {
			for _, c := range storetest.Clusters(t) {
				t.Run(c.Name, func(t *testing.T) {
					db := migrated(t, c)
					for _, i := range x.indexes {
						storetest.Exec(t, db.SuperURL, "DROP INDEX "+i)
					}
					ctx := itestCtx(t)
					conn, writer, err := x.writes[0].run(ctx, db.SuperURL)
					if err != nil {
						t.Fatal(err)
					}
					defer func() { _ = conn.Close(context.Background()) }()
					done := make(chan error, 1)
					go func() {
						_, err := Migrate(ctx, db.OwnerURL, MigrateOptions{Seed: testSeed})
						done <- err
					}()
					super := storetest.OpenSession(t, db.SuperURL)
					var longest time.Duration
					blocked := false
					for end := time.Now().Add(open); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
						blocked = blocked || super.String(`SELECT count(*)::text FROM pg_stat_activity
							WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'CREATE INDEX%'`) != "0"
						for _, w := range x.writes {
							t0 := time.Now()
							c, tx, err := w.run(ctx, db.SuperURL)
							if err != nil {
								t.Fatal(err)
							}
							err = tx.Commit(ctx)
							longest = max(longest, time.Since(t0))
							_ = c.Close(ctx)
							if err != nil {
								t.Fatal(err)
							}
						}
					}
					if !blocked {
						t.Error("migrate never waited for the open transaction")
					}
					if longest > most {
						t.Errorf("a write waited %v behind migrate, want at most %v", longest, most)
					}
					select {
					case err := <-done:
						t.Fatalf("migrate ended beside the open transaction: %v", err)
					default:
					}
					if err := writer.Commit(ctx); err != nil {
						t.Fatal(err)
					}
					if err := <-done; err != nil {
						t.Fatalf("migrate once the transaction had ended: %v", err)
					}
					for _, i := range x.indexes {
						if v := super.String("SELECT coalesce((SELECT indisvalid::text FROM pg_index WHERE indexrelid = to_regclass('" + i + "')), 'missing')"); v != "true" {
							t.Errorf("%s: valid %s", i, v)
						}
					}
					t.Logf("the longest write beside migrate: %v", longest.Round(time.Millisecond))
				})
			}
		})
	}
}

// TestBriefLockGivesUp (#851): a statement that never gets its lock is given up after the limit, with an
// error that says what to do; the connection's own lock timeout is back then.
func TestBriefLockGivesUp(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, ctx := migrated(t, c), itestCtx(t)
			holder, _, err := sqlWrite{"LOCK TABLE alert_transitions IN ROW EXCLUSIVE MODE", nil}.run(ctx, db.SuperURL)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = holder.Close(context.Background()) }()
			pool, err := sql.Open("pgx", db.OwnerURL)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = pool.Close() }()
			conn, err := pool.Conn(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conn.Close() }()
			start := time.Now()
			err = (&briefLock{conn: conn, limit: 5 * time.Second}).exec(ctx, "CREATE INDEX x ON ONLY public.alert_transitions (org_id)")
			if took := time.Since(start); took < 3*time.Second || took > 10*time.Second {
				t.Errorf("gave up after %v, want about 4 s", took)
			}
			if SQLState(err) != "55P03" || !strings.Contains(err.Error(), "run migrate again when that transaction has ended") {
				t.Errorf("the error: %v", err)
			}
			var limit string
			if err := conn.QueryRowContext(ctx, "SHOW lock_timeout").Scan(&limit); err != nil || limit != followUpLockTimeout {
				t.Errorf("lock_timeout is %q afterwards, %v; want %s", limit, err, followUpLockTimeout)
			}
		})
	}
}
