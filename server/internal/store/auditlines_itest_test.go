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

// itest:audit-lines-cursor (T11-017, ENT-019): one server at a time has the cursor, and the others don't wait for it; it begins at the head of the log and moves only with the transaction; who holds it and
// does nothing loses it.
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
			take := func(ctx context.Context, tx *OrgTx, hold time.Duration, want time.Time, free bool) {
				t.Helper()
				if at, ok, err := tx.TakeAuditLines(ctx, hold); err != nil || ok != free || !at.Equal(want) {
					t.Errorf("taken: %v, %v, %v; want %v, %v", at, ok, err, want, free)
				}
			}
			start := func(ctx context.Context, tx *OrgTx) error { return tx.StartAuditLines(ctx) }
			now := time.Now().UTC()
			must(start) // of an empty log: its first entry counts, whatever the clock of who writes it
			waits(0)
			one := write(now.Add(-time.Minute))
			must(start) // again: it stays where it is
			waits(1)
			must(func(ctx context.Context, held *OrgTx) error {
				take(ctx, held, time.Minute, time.Time{}, true)
				must(func(ctx context.Context, tx *OrgTx) error { take(ctx, tx, time.Minute, time.Time{}, false); return nil })
				write(now) // no change waits for who writes lines
				return held.AdvanceAuditLines(ctx, one.At)
			})
			waits(1)
			write(now)
			write(now)
			waits(2) // no further than that
			no := errors.New("no")
			if err := tx(func(ctx context.Context, tx *OrgTx) error {
				take(ctx, tx, time.Minute, one.At, true)
				return errors.Join(tx.AdvanceAuditLines(ctx, now), no)
			}); !errors.Is(err, no) {
				t.Error(err)
			}
			if err := tx(func(ctx context.Context, held *OrgTx) error {
				take(ctx, held, 50*time.Millisecond, one.At, true)
				time.Sleep(time.Second)
				must(func(ctx context.Context, tx *OrgTx) error { take(ctx, tx, time.Minute, one.At, true); return nil })
				return held.AdvanceAuditLines(ctx, now)
			}); err == nil {
				t.Error("who held it for too long moved it")
			}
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
