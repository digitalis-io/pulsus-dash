//go:build itest

package main

import (
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// personalMigration is the migration of the Personal areas (#879).
const personalMigration = 47

// TestPersonalOldBinary (itest:personal-old-binary, T11-015, #879): the previous release on this schema
// sees the Personal area as a folder it can't rename, move or delete; it saves and moves boards into it,
// and the folders it makes and moves there get the owner. Everyone is one principal in both releases, so
// it shows nothing to anyone that this one hides.
func TestPersonalOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if s := oldSchema(t); s >= personalMigration || s < foldersMigration {
		t.Skipf("the previous release has schema %d; this test needs 46", s)
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx := itestCtx(t)
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			old := startOld(t, bin, db)
			cfg, env := dbConfig(t, db, seedYAML)
			n := startServe(t, cfg, env)
			n.waitReady(t)
			const folders, tree = "/api/dash/v1/folders", "/api/dash/v1/board-tree"
			code, _, b := do(t, n, "POST", folders, []byte(`{"title":"Drafts","parent":"personal"}`))
			if code != 201 {
				t.Fatalf("create a folder in Personal = %d %s", code, b)
			}
			drafts, _ := obj(t, b)["uid"].(string)
			root := storetest.QueryString(t, db.SuperURL, "SELECT uid FROM folders WHERE owner_id IS NOT NULL AND parent_id IS NULL")
			for _, x := range []struct{ method, path, body string }{
				{"PATCH", folders + "/" + root, `{"title":"Mine"}`}, {"PATCH", folders + "/" + root, `{"parent":"` + drafts + `"}`}, {"DELETE", folders + "/" + root, ``},
			} {
				if code, _, b := doAt(t, old, x.method, x.path, []byte(x.body)); code < 400 || code > 499 {
					t.Errorf("old %s of the area %s = %d %s, want a refusal", x.method, x.body, code, b)
				}
			}
			create := func(title, parent string) string {
				t.Helper()
				code, _, b := doAt(t, old, "POST", folders, []byte(`{"title":"`+title+`","parent":"`+parent+`"}`))
				if code != 201 {
					t.Fatalf("old create of %s = %d %s", title, code, b)
				}
				uid, _ := obj(t, b)["uid"].(string)
				return uid
			}
			owner := func(uid string) string {
				return storetest.QueryString(t, db.SuperURL, "SELECT coalesce(owner_id::text, 'shared') FROM folders WHERE uid = $1", uid)
			}
			me := core.LocalPrincipalID.String()
			below, shared := create("Below", drafts), create("Kafka", "root")
			if owner(below) != me || owner(shared) != "shared" {
				t.Errorf("the old release's folders belong to %s and %s", owner(below), owner(shared))
			}
			sub := create("Brokers", shared)
			for _, x := range [][2]string{{drafts, me}, {"root", "shared"}} {
				if code, _, b := doAt(t, old, "PATCH", folders+"/"+shared, []byte(`{"parent":"`+x[0]+`"}`)); code != 200 {
					t.Fatalf("old move of a folder = %d %s", code, b)
				}
				if owner(shared) != x[1] || owner(sub) != x[1] {
					t.Errorf("after the old release's move the owners are %s and %s, want %s", owner(shared), owner(sub), x[1])
				}
			}
			code, _, b = doAt(t, old, "POST", boardsURL, []byte(`{"spec":{"title":"Lag","panels":[],"sections":[]}}`))
			if code != 201 {
				t.Fatalf("old create = %d %s", code, b)
			}
			uid, _ := obj(t, b)["uid"].(string)
			if code, _, b := doAt(t, old, "PUT", boardsURL+"/"+uid+"/folder", []byte(`{"folder":"`+below+`"}`)); code != 204 {
				t.Errorf("old move of a board = %d %s", code, b)
			}
			if code, _, b := doAt(t, old, "PUT", boardsURL+"/"+uid, []byte(`{"spec":{"title":"Lag 2","panels":[],"sections":[]}}`), "If-Match", `"1"`); code != 200 {
				t.Errorf("old save = %d %s", code, b)
			}
			if code, _, b := doAt(t, old, "GET", boardsURL, nil); code != 200 || len(obj(t, b)["items"].([]any)) != 1 {
				t.Errorf("old list = %d %s, want the board", code, b)
			}
			code, _, b = do(t, n, "GET", boardsURL, nil)
			items, _ := obj(t, b)["items"].([]any)
			if code != 200 || len(items) != 1 || items[0].(map[string]any)["personal"] != true {
				t.Errorf("list = %d %s, want the board, personal", code, b)
			}
			if code, _, b := do(t, n, "GET", tree, nil); code != 200 || obj(t, b)["private"] != false {
				t.Errorf("tree = %d %s", code, b)
			}
		})
	}
}
