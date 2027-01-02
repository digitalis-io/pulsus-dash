//go:build itest

package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:audit-lines-cursor (T11-017, ENT-019): one server at a time has the claim, and only the last one to claim moves the cursor, also when its time ran out; it begins at the head of the log.
func TestAuditLinesCursor(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d, org := openApp(t, db), bootstrapOrg(t, db)
			tx := func(fn func(ctx context.Context, tx *OrgTx) error) error { return d.Tx(itestCtx(t), org, fn) }
			must := func(fn func(ctx context.Context, tx *OrgTx) error) {
				t.Helper()
				if err := tx(fn); err != nil {
					t.Fatal(err)
				}
			}
			waits := func(want int) {
				t.Helper()
				must(func(ctx context.Context, tx *OrgTx) error {
					if n, err := tx.AuditLinesWaiting(ctx, 2); err != nil || n != want {
						t.Errorf("%d entries wait, %v; want %d", n, err, want)
					}
					return nil
				})
			}
			write := func(at time.Time) (ev core.AuditEvent) {
				t.Helper()
				must(func(ctx context.Context, tx *OrgTx) (err error) {
					ev, err = tx.AppendAudit(ctx, core.AuditEvent{ID: uuid.New(), At: at, Actor: core.LocalActor(), Action: "test"})
					return err
				})
				return ev
			}
			one, two := uuid.New(), uuid.New()
			take := func(claim uuid.UUID, hold time.Duration, want time.Time, free bool) {
				t.Helper()
				must(func(ctx context.Context, tx *OrgTx) error {
					if at, ok, err := tx.TakeAuditLines(ctx, claim, hold); err != nil || ok != free || !at.Equal(want) {
						t.Errorf("taken: %v, %v, %v; want %v, %v", at, ok, err, want, free)
					}
					return nil
				})
			}
			end := func(claim uuid.UUID, last time.Time, want error) {
				t.Helper()
				if err := tx(func(ctx context.Context, tx *OrgTx) error { return tx.EndAuditLines(ctx, claim, last) }); !errors.Is(err, want) {
					t.Errorf("the end: %v, want %v", err, want)
				}
			}
			start := func(ctx context.Context, tx *OrgTx) error { return tx.StartAuditLines(ctx) }
			now := time.Now().UTC()
			must(start) // of an empty log: its first entry counts, whatever the clock of who writes it
			waits(0)
			first := write(now.Add(-time.Minute)).At
			must(start) // again: it stays where it is
			waits(1)
			take(one, time.Minute, time.Time{}, true)
			take(two, time.Minute, time.Time{}, false)
			end(two, now, core.ErrFenced)
			end(one, time.Time{}, nil) // nothing was written
			waits(1)
			take(two, time.Minute, time.Time{}, true)
			end(two, first, nil)
			waits(0)
			for range 3 {
				write(now)
			}
			waits(2) // no further than that
			take(one, 50*time.Millisecond, first, true)
			time.Sleep(100 * time.Millisecond)
			take(two, 50*time.Millisecond, first, true)
			time.Sleep(100 * time.Millisecond)
			end(one, now, core.ErrFenced)              // another one has claimed since, though that ran out too
			end(two, first.Add(time.Microsecond), nil) // nobody has
			take(two, time.Minute, first.Add(time.Microsecond), true)
			end(two, now.Add(time.Second), nil)
			waits(0)
			storetest.Exec(t, db.SuperURL, "DELETE FROM audit_line_cursors")
			must(start) // of a log with entries: none of them counts
			waits(0)
		})
	}
}

// itest:audit-lines-migration (T11-012): migration 60 is an empty table beside the others, which the application can't take a row from.
func TestMigration60(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			migrateTo(t, db, 59)
			d, org := openApp(t, db), newOrg(t, db, "one")
			write := func() {
				t.Helper()
				if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					_, err := tx.AppendAudit(ctx, core.AuditEvent{ID: uuid.New(), At: time.Now(), Actor: core.LocalActor(), Action: "test"})
					return err
				}); err != nil {
					t.Error(err)
				}
			}
			write()
			migrateTo(t, db, 60)
			write()
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_line_cursors"); n != 0 {
				t.Errorf("%d rows", n)
			}
			for _, stmt := range []string{"DELETE FROM audit_line_cursors", "TRUNCATE audit_line_cursors"} {
				if code := storetest.OrgExecCode(t, db.AppURL, org, stmt); code != "42501" {
					t.Errorf("%s: %q, want 42501", stmt, code)
				}
			}
		})
	}
}
