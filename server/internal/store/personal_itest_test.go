//go:build itest

package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:personal-migration (#879): 46 to 47 leaves every folder shared and every row as it was; the
// owner of a folder follows from its path, whoever writes it; an owner has one root; and the statements
// of the releases of schema 45 and 46 still run.
func TestMigration47(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, 46), Seed: seed}); err != nil {
				t.Fatalf("migrate to 46: %v", err)
			}
			str := func(sql string, args ...any) string {
				t.Helper()
				return storetest.QueryString(t, db.SuperURL, sql, args...)
			}
			org := uuid.MustParse(str("SELECT bootstrap_org_id::text FROM install_state"))
			storetest.Exec(t, db.SuperURL, `INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT DO NOTHING`, org)
			storetest.Exec(t, db.SuperURL, `INSERT INTO folders (org_id, id, uid, title, path, parent_id) SELECT org_id, gen_random_uuid(), 'f-' || g, 'f ' || g, '/f-' || g || '/', id
				FROM folders, generate_series(1, 20) g`)
			storetest.Exec(t, db.SuperURL, `INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag)
				SELECT org_id, gen_random_uuid(), uid || '-b-' || g, id, 'b ' || g, 1, 1 FROM folders, generate_series(1, 25) g`)
			state := func() string {
				return str(`SELECT (SELECT string_agg((to_jsonb(f) - 'owner_id')::text, ',' ORDER BY id) FROM folders f)
					|| (SELECT md5(string_agg((to_jsonb(b) - 'shared_version')::text, ',' ORDER BY id)) FROM boards b)
					|| (SELECT string_agg(relname || relfilenode, ',' ORDER BY relname) FROM pg_class WHERE relkind = 'r' AND relname IN ('folders', 'boards'))`)
			}
			before := state()
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			if after := state(); after != before {
				t.Errorf("rows or files changed:\n%s\n%s", before, after)
			}
			if got := str("SELECT (SELECT count(owner_id) FROM folders) || ' ' || (SELECT count(shared_version) FROM boards)"); got != "0 0" {
				t.Fatalf("owners and shared versions %q, want none", got)
			}

			u1, u2 := uuid.New(), uuid.New()
			const root = `INSERT INTO folders (org_id, id, uid, title, path, managed_by, owner_id) VALUES ($1, gen_random_uuid(), $2, 'Personal', '/' || $2::text || '/', 'system', $3)`
			do := func(sql string) {
				t.Helper()
				if got := storetest.OrgExecCode(t, db.AppURL, org, sql); got != "" {
					t.Errorf("%s: SQLSTATE %s", sql, got)
				}
			}
			for uid, owner := range map[string]uuid.UUID{"p1": u1, "p2": u2} {
				storetest.OrgExec(t, db.AppURL, org, root, org, uid, owner)
			}
			if got := storetest.ExecCode(t, db.SuperURL, root, org, "p3", u1); got != "23505" {
				t.Errorf("a second root of one owner: SQLSTATE %q, want 23505", got)
			}
			owner := func(uid string) string {
				t.Helper()
				return str("SELECT coalesce(owner_id::text, 'shared') FROM folders WHERE uid = $1", uid)
			}
			is := func(when, uid, want string) {
				t.Helper()
				if got := owner(uid); got != want {
					t.Errorf("%s the owner of %s is %s, want %s", when, uid, got, want)
				}
			}
			// The statements of schema 46 (InsertFolder, SetFolder, MoveFolderPaths) know no owner.
			do(`INSERT INTO folders (org_id, id, uid, title, parent_id, path) SELECT org_id, gen_random_uuid(), 'in', 'In', id, path || 'in/' FROM folders WHERE uid = 'p1'`)
			is("made below a root,", "in", u1.String())
			do(`UPDATE folders SET title = 'f 1', parent_id = (SELECT id FROM folders WHERE uid = 'in') WHERE uid = 'f-1'`)
			do(`UPDATE folders SET path = '/p1/in/f-1/' || substr(path, char_length('/f-1/') + 1) WHERE uid <> 'root' AND starts_with(path, '/f-1/')`)
			is("moved to Personal,", "f-1", u1.String())
			do(`UPDATE folders SET parent_id = (SELECT id FROM folders WHERE uid = 'root'), path = '/f-1/' WHERE uid = 'f-1'`)
			is("moved to Shared,", "f-1", "shared")
			do(`UPDATE folders SET owner_id = '` + u2.String() + `' WHERE uid IN ('in', 'f-2')`)
			is("written by hand,", "in", u1.String())
			is("written by hand,", "f-2", "shared")
			is("beside all that,", "p2", u2.String())
			// The statements of schema 45 and 46 on boards, as they are in those releases.
			do(`INSERT INTO folders (org_id, id, uid, title, path) SELECT org_id, gen_random_uuid(), 'root', 'Root', '/' FROM folders WHERE uid = 'root' ON CONFLICT (org_id, uid) DO NOTHING`)
			do(`INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag, tags, tags_version) SELECT org_id, gen_random_uuid(), 'old', id, 'Old', 1, 1, '{a}', 1
				FROM folders WHERE uid = 'root' ON CONFLICT (org_id, uid) DO NOTHING RETURNING id`)
			do(`SELECT id, etag, head_version FROM boards WHERE uid = 'old' AND deleted_at IS NULL FOR UPDATE`)
			do(`UPDATE boards SET head_version = 2, etag = etag + 1, title = 'Old 2', tags = '{b}', tags_version = 2 WHERE uid = 'old'`)
			do(`UPDATE boards SET folder_id = (SELECT id FROM folders WHERE uid = 'in') WHERE uid = 'old'`)
			do(`SELECT id FROM folders WHERE uid = 'in' AND deleted_at IS NULL FOR SHARE`)
			do(`SELECT id, (deleted_at IS NOT NULL)::boolean AS deleted FROM folders WHERE uid = 'in'`)
			do(`UPDATE boards SET deleted_at = now(), etag = etag + 1 WHERE uid = 'old'`)
			if got := str("SELECT title || ' ' || etag || ' ' || (deleted_at IS NOT NULL) || ' ' || coalesce(shared_version::text, 'null') FROM boards WHERE uid = 'old'"); got != "Old 2 3 true null" {
				t.Errorf("the older releases' board is %q", got)
			}
		})
	}
}
