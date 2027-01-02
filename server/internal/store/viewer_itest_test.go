//go:build itest

package store

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:board-row-security (#60 §2, migration 50): statements that forget the filter of #879 altogether still show and change nothing of
// other people's Personal areas, in any of the five tables. Without a viewer they see everything while sign-in is off,
// as the release before does, and shared boards only while it is on.
func TestBoardRowSecurity(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org, _ := twoOrgs(t, db)
			ada, ben := uuid.New(), uuid.New()
			o := uuid.UUID(org)
			storetest.Exec(t, db.SuperURL, "DELETE FROM board_imports WHERE org_id = $1", o)
			storetest.Exec(t, db.SuperURL, "DELETE FROM board_events WHERE org_id = $1", o)
			storetest.Exec(t, db.SuperURL, "DELETE FROM board_versions WHERE org_id = $1", o)
			storetest.Exec(t, db.SuperURL, "DELETE FROM boards WHERE org_id = $1", o)
			storetest.Exec(t, db.SuperURL, "UPDATE alert_rules SET folder_id = folder_id WHERE org_id = $1", o)
			storetest.Exec(t, db.SuperURL, "UPDATE folders SET title = 'shared' WHERE org_id = $1", o)
			for name, who := range map[string]uuid.UUID{"ada": ada, "ben": ben, "local": core.LocalPrincipalID} {
				storetest.Exec(t, db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path, managed_by, owner_id) VALUES ($1, gen_random_uuid(), $2, $2, '/' || $2::text || '/', 'system', $3)", o, name, who)
				storetest.Exec(t, db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path, parent_id, deleted_at) SELECT org_id, gen_random_uuid(), uid || '-sub', uid || '-sub', path || uid || '-sub/', id, now() FROM folders WHERE org_id = $1 AND uid = $2", o, name)
			}
			storetest.Exec(t, db.SuperURL, "INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag) SELECT org_id, gen_random_uuid(), title, id, title, 1, 1 FROM folders WHERE org_id = $1", o)
			storetest.Exec(t, db.SuperURL, `INSERT INTO board_versions (org_id, board_id, version, spec, schema_version, content_hash, author_kind, message, source)
				SELECT org_id, id, 1, '{}', 1, sha256(uid::bytea), 'local', uid, 'ui' FROM boards WHERE org_id = $1`, o)
			storetest.Exec(t, db.SuperURL, `INSERT INTO board_imports (org_id, board_id, version, source_key, source_hash, source_name, converter, report)
				SELECT org_id, id, 1, uid, sha256(uid::bytea), uid, 1, '{}' FROM boards WHERE org_id = $1`, o)
			storetest.Exec(t, db.SuperURL, `INSERT INTO board_events (org_id, board_id, id, kind, version, uid, author_kind, private, live)
				SELECT org_id, id, gen_random_uuid(), 'move', 1, uid, 'local', false, true FROM boards WHERE org_id = $1`, o)
			tables := map[string]string{"folders": "title", "boards": "uid", "board_versions": "message", "board_imports": "source_name", "board_events": "uid"}
			d, err := Open(itestCtx(t), db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			mine := func(name string) []string { return []string{name, name + "-sub", "shared"} }
			all := []string{"ada", "ada-sub", "ben", "ben-sub", "local", "local-sub", "shared"}
			for _, on := range []bool{false, true} {
				storetest.Exec(t, db.SuperURL, "DELETE FROM install_state")
				storetest.Exec(t, db.SuperURL, "INSERT INTO install_state (singleton, bootstrap_org_id, sign_in_since) VALUES (true, $1, CASE WHEN $2 THEN now() END)", o, on)
				nobody := all
				if on {
					nobody = []string{"shared"}
				}
				for _, x := range []struct {
					who  string
					ctx  context.Context
					want []string
				}{
					{"the system", WithSystem(itestCtx(t)), all},
					{"Ada", WithViewer(itestCtx(t), ada), mine("ada")},
					{"Ben", WithViewer(itestCtx(t), ben), mine("ben")},
					{"a new user", WithViewer(itestCtx(t), uuid.New()), []string{"shared"}},
					{"the local principal", WithViewer(itestCtx(t), core.LocalPrincipalID), mine("local")},
					{"nobody", itestCtx(t), nobody},
				} {
					err := d.Tx(x.ctx, org, func(ctx context.Context, tx *OrgTx) error {
						for table, col := range tables {
							got, err := tx.QueryStringsForTest(ctx, "SELECT DISTINCT "+col+" FROM "+table+" ORDER BY 1")
							if err != nil {
								return fmt.Errorf("%s: %w", table, err)
							}
							if !slices.Equal(got, x.want) {
								t.Errorf("sign-in %v: %s sees in %s %v, want %v", on, x.who, table, got, x.want)
							}
						}
						// Nor do they change, lock or take anything.
						for _, sql := range []string{"UPDATE folders SET deleted_at = NULL", "UPDATE boards SET etag = etag + 1", "SELECT 1 FROM boards FOR UPDATE", "SELECT 1 FROM folders FOR SHARE"} {
							tag, err := tx.tx.Exec(ctx, sql)
							if err != nil {
								return err
							}
							if int(tag.RowsAffected()) != len(x.want) {
								t.Errorf("sign-in %v: %s: %q on %d rows, want %d", on, x.who, sql, tag.RowsAffected(), len(x.want))
							}
						}
						return nil
					})
					if x.who == "the local principal" && on {
						if err == nil || !strings.Contains(err.Error(), core.ErrSignInOn.Error()) {
							t.Errorf("the local principal while sign-in is on: %v", err)
						}
					} else if err != nil {
						t.Errorf("sign-in %v: %s: %v", on, x.who, err)
					}
				}
				// A board or folder can't be put into somebody else's area, nor one's own given to them.
				for _, sql := range []string{
					"INSERT INTO folders (org_id, id, uid, title, path, owner_id) VALUES ($1, gen_random_uuid(), 'x', 'x', '/x/', $2)",
					"UPDATE folders SET owner_id = $2 WHERE org_id = $1 AND uid = 'ada'",
					"UPDATE boards SET folder_id = (SELECT id FROM (SELECT $2::uuid) x(id)) WHERE org_id = $1 AND uid = 'ada'",
				} {
					arg := ben
					if strings.HasPrefix(sql, "UPDATE boards") {
						arg = uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM folders WHERE org_id = $1 AND uid = 'ben'", o))
					}
					err := d.Tx(WithViewer(itestCtx(t), ada), org, func(ctx context.Context, tx *OrgTx) error {
						_, err := tx.tx.Exec(ctx, sql, o, arg)
						return err
					})
					if SQLState(err) != "42501" {
						t.Errorf("sign-in %v: %s: %v, want SQLSTATE 42501", on, sql, err)
					}
				}
			}
		})
	}
}

// itest:audit-viewer (ADR-0106): what the audit log reads as the server itself ends with that read, whatever becomes of it: nested, after an error in Go and after one of the database, whose error is the one that is
// told. The next transaction of the connection is for whom it says.
func TestAsSystem(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org, _ := twoOrgs(t, db)
			d, err := Open(itestCtx(t), db.AppURL, 1)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			ada := uuid.New()
			is := func(ctx context.Context, tx *OrgTx, when, want string) {
				t.Helper()
				if got, err := tx.QueryStringsForTest(ctx, "SELECT current_setting('pulsus.viewer')"); err != nil || len(got) != 1 || got[0] != want {
					t.Errorf("%s: %v %v, want %s", when, got, err, want)
				}
			}
			oops := errors.New("oops")
			if err := d.Tx(WithViewer(itestCtx(t), ada), org, func(ctx context.Context, tx *OrgTx) error {
				if err := tx.asSystem(ctx, func() error {
					is(ctx, tx, "inside", systemViewer)
					if err := tx.asSystem(ctx, func() error { return oops }); !errors.Is(err, oops) {
						t.Errorf("nested: %v", err)
					}
					is(ctx, tx, "after the inner one", systemViewer)
					return nil
				}); err != nil {
					return err
				}
				is(ctx, tx, "afterwards", ada.String())
				if err := tx.asSystem(ctx, func() error { return oops }); !errors.Is(err, oops) {
					t.Errorf("an error in Go: %v", err)
				}
				is(ctx, tx, "after an error in Go", ada.String())
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			err = d.Tx(WithViewer(itestCtx(t), ada), org, func(ctx context.Context, tx *OrgTx) error {
				if err := tx.SetStatementTimeout(ctx, 20*time.Millisecond); err != nil {
					return err
				}
				return tx.asSystem(ctx, func() error { _, err := tx.tx.Exec(ctx, "SELECT pg_sleep(5)"); return err })
			})
			if !IsTimeout(err) {
				t.Errorf("a read that takes too long: %v", err)
			}
			if err := d.Tx(WithShared(itestCtx(t)), org, func(ctx context.Context, tx *OrgTx) error {
				is(ctx, tx, "the next transaction", sharedViewer)
				return nil
			}); err != nil {
				t.Fatal(err)
			}
		})
	}
}
