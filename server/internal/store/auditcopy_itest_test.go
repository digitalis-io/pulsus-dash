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

// itest:audit-copy-mark (T11-017, ENT-019): one server at a time moves the mark, by the database's clock, and never one that has lost the claim; a failure holds all of them back, and is over when the
// mark moves or nothing is left.
func TestAuditCopyMark(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d, org := openApp(t, db), bootstrapOrg(t, db)
			a, b := uuid.New(), uuid.New()
			tx := func(fn func(ctx context.Context, tx *OrgTx) error) error { return d.Tx(itestCtx(t), org, fn) }
			must := func(fn func(ctx context.Context, tx *OrgTx) error) {
				t.Helper()
				if err := tx(fn); err != nil {
					t.Fatal(err)
				}
			}
			state := func() (s AuditCopyState) {
				t.Helper()
				must(func(ctx context.Context, tx *OrgTx) (err error) { s, err = tx.AuditCopyState(ctx); return err })
				return s
			}
			claim := func(who uuid.UUID, ttl time.Duration) (cur AuditCopyCursor, ok bool) {
				t.Helper()
				must(func(ctx context.Context, tx *OrgTx) (err error) {
					cur, ok, err = tx.ClaimAuditCopy(ctx, who, ttl)
					return err
				})
				return cur, ok
			}
			write := func(at time.Time) (ev core.AuditEvent) {
				t.Helper()
				must(func(ctx context.Context, tx *OrgTx) (err error) {
					ev, err = tx.AppendAudit(ctx, core.AuditEvent{ID: uuid.New(), At: at, Actor: core.LocalActor(), Action: "test"})
					return err
				})
				return ev
			}
			start := func(ctx context.Context, tx *OrgTx) error { return tx.StartAuditCopy(ctx) }
			now := time.Now().UTC()

			must(start) // of an empty log: its first entry counts, whatever the clock of who writes it
			if s := state(); !s.Last.IsZero() || !s.Oldest.IsZero() || s.Busy || s.Now.Sub(now).Abs() > time.Minute {
				t.Errorf("an empty log: %+v", s)
			}
			if rows := storetest.QueryString(t, db.SuperURL, "SELECT last_at::text || coalesce(last_id::text, '') FROM audit_export_cursors"); rows != "-infinity" {
				t.Errorf("the mark of an empty log: %s", rows)
			}
			one, two := write(now.Add(-time.Minute)), write(now)
			must(start) // again: it stays where it is
			if s := state(); !s.Last.IsZero() || !s.Oldest.Equal(one.At) {
				t.Errorf("after two entries: %+v", s)
			}
			if cur, ok := claim(a, time.Hour); !ok || !cur.At.IsZero() || cur.Failures != 0 {
				t.Errorf("the first claim: %+v, %v", cur, ok)
			}
			if _, ok := claim(b, time.Hour); ok || !state().Busy {
				t.Error("two have it at once")
			}
			must(func(ctx context.Context, tx *OrgTx) error {
				return tx.AdvanceAuditCopy(ctx, a, one.At, one.ID, 0, time.Millisecond)
			})
			time.Sleep(5 * time.Millisecond)
			if cur, ok := claim(b, time.Hour); !ok || !cur.At.Equal(one.At) {
				t.Errorf("after the claim ran out: %+v, %v", cur, ok)
			}
			for name, fn := range map[string]func(ctx context.Context, tx *OrgTx) error{
				"renew": func(ctx context.Context, tx *OrgTx) error { _, err := tx.RenewAuditCopy(ctx, a, time.Hour); return err },
				"skip": func(ctx context.Context, tx *OrgTx) error {
					_, err := tx.SkipOldAudit(ctx, a, 0, 9, time.Minute)
					return err
				},
				"advance": func(ctx context.Context, tx *OrgTx) error {
					return tx.AdvanceAuditCopy(ctx, a, two.At, two.ID, 0, time.Hour)
				},
				"fail":    func(ctx context.Context, tx *OrgTx) error { return tx.FailAuditCopy(ctx, a, time.Hour, "x") },
				"release": func(ctx context.Context, tx *OrgTx) error { return tx.ReleaseAuditCopy(ctx, a) },
			} {
				if err := tx(fn); !errors.Is(err, core.ErrFenced) {
					t.Errorf("%s by who has lost it: %v", name, err)
				}
			}

			must(func(ctx context.Context, tx *OrgTx) error {
				return tx.FailAuditCopy(ctx, b, 20*time.Millisecond, "away")
			})
			first := state()
			if _, ok := claim(a, time.Hour); ok || !first.Busy || first.FailingSince.Sub(first.Now).Abs() > 10*time.Second || !first.Last.Equal(one.At) {
				t.Errorf("after a failure: %+v, claimed %v", first, ok)
			}
			time.Sleep(25 * time.Millisecond)
			if cur, ok := claim(a, time.Hour); !ok || cur.Failures != 1 {
				t.Errorf("after the wait: %+v, %v", cur, ok)
			}
			must(func(ctx context.Context, tx *OrgTx) error { return tx.FailAuditCopy(ctx, a, 0, "away") })
			if s := state(); !s.FailingSince.Equal(first.FailingSince) {
				t.Errorf("a second failure is since %v, and the first since %v", s.FailingSince, first.FailingSince)
			}
			if cur, ok := claim(a, time.Hour); !ok || cur.Failures != 2 {
				t.Errorf("after the second failure: %+v, %v", cur, ok)
			}
			must(func(ctx context.Context, tx *OrgTx) error { // both, in one step
				old, err := tx.SkipOldAudit(ctx, a, 0, 9, time.Minute)
				if !old.From.Equal(two.At) || !old.To.Equal(two.At) || old.Count != 1 || old.OrMore {
					t.Errorf("skipped %+v, want %v", old, two.At)
				}
				if none, err := tx.SkipOldAudit(ctx, a, 0, 9, time.Minute); err != nil || none != (AuditSkipped{}) {
					t.Errorf("with nothing to skip: %+v, %v", none, err)
				}
				return errors.Join(err, tx.ReleaseAuditCopy(ctx, a))
			})
			if s := state(); !s.FailingSince.IsZero() || !s.Oldest.IsZero() || !s.Last.Equal(two.At) || s.Busy {
				t.Errorf("with nothing left: %+v", s)
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT skipped || ' ' || failures || ' ' || (retry_at IS NULL) || ' ' || (last_error IS NULL) FROM audit_export_cursors"); got != "1 0 true true" {
				t.Errorf("with nothing left the row has %s", got)
			}
		})
	}
}

// itest:audit-copy-migration (T11-012): migration 60 is an empty table beside the others, which the application can't take a row from, and lets the watchdog keep its
// warning of the copy beside those that are there, and no other word.
func TestMigration60(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			migrateTo(t, db, 59)
			d, org := openApp(t, db), newOrg(t, db, "one")
			append59 := func() error {
				return d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					_, err := tx.AppendAudit(ctx, core.AuditEvent{ID: uuid.New(), At: time.Now(), Actor: core.LocalActor(), Action: "test"})
					return err
				})
			}
			before := append59()
			warn := func(kind string) string {
				return storetest.OrgExecCode(t, db.AppURL, org, "INSERT INTO pipeline_alerts (org_id, kind, subject, state, since, episode, detail) VALUES (pulsus_org(), $1, 'org', 'firing', now(), 1, '{}')", kind)
			}
			if a, b := warn("no_leader"), warn("audit_copy_behind"); a != "" || b != "23514" {
				t.Errorf("warnings at 59: %q, %q", a, b)
			}
			migrateTo(t, db, 60)
			if a, b, c := warn("rate_limits_inactive"), warn("audit_copy_behind"), warn("other"); a != "" || b != "" || c != "23514" {
				t.Errorf("warnings at 60: %q, %q, %q", a, b, c)
			}
			if after := append59(); before != nil || after != nil {
				t.Errorf("writing the log: %v, %v", before, after)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_export_cursors"); n != 0 {
				t.Errorf("%d rows", n)
			}
			for _, stmt := range []string{"DELETE FROM audit_export_cursors", "TRUNCATE audit_export_cursors"} {
				if code := storetest.OrgExecCode(t, db.AppURL, org, stmt); code != "42501" {
					t.Errorf("%s: %q, want 42501", stmt, code)
				}
			}
		})
	}
}
