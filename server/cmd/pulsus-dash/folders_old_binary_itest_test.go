//go:build itest

package main

import (
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// foldersMigration is the migration of the board folders (#877).
const foldersMigration = 46

// TestFoldersOldBinary (itest:folders-old-binary, T11-015, #877): the previous release on this schema
// lists, creates, saves and deletes boards while this one makes folders; its create goes to the top
// level, its save of a board in a folder leaves it there, and it knows none of the new routes.
func TestFoldersOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= foldersMigration {
		t.Skip("the previous release has migration 46")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx := itestCtx(t)
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			old := startOld(t, bin, db)
			boardCRUD(t, old, nil)
			cfg, env := dbConfig(t, db, seedYAML)
			n := startServe(t, cfg, env)
			n.waitReady(t)
			const folders, tree = "/api/dash/v1/folders", "/api/dash/v1/board-tree"
			code, _, b := do(t, n, "POST", folders, []byte(`{"title":"Kafka","parent":"root"}`))
			if code != 201 {
				t.Fatalf("create a folder = %d %s", code, b)
			}
			f, _ := obj(t, b)["uid"].(string)
			board := func(title string) []byte {
				return []byte(`{"spec":{"title":"` + title + `","panels":[],"sections":[]}}`)
			}
			code, _, b = doAt(t, old, "POST", boardsURL, board("Lag"))
			if code != 201 {
				t.Fatalf("old create = %d %s", code, b)
			}
			uid, _ := obj(t, b)["uid"].(string)
			folderOf := func() string {
				return storetest.QueryString(t, db.SuperURL, "SELECT f.uid FROM boards b JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id WHERE b.uid = $1", uid)
			}
			if got := folderOf(); got != "root" {
				t.Errorf("the old release's board is in %s, want root", got)
			}
			if code, _, b := do(t, n, "PUT", boardsURL+"/"+uid+"/folder", []byte(`{"folder":"`+f+`"}`)); code != 204 {
				t.Fatalf("move = %d %s", code, b)
			}
			if code, _, b := doAt(t, old, "PUT", boardsURL+"/"+uid, board("Lag 2"), "If-Match", `"1"`); code != 200 {
				t.Errorf("old save of a moved board = %d %s", code, b)
			}
			if got := folderOf(); got != f {
				t.Errorf("after the old release's save the board is in %s, want %s", got, f)
			}
			if code, _, b := doAt(t, old, "GET", boardsURL, nil); code != 200 || len(obj(t, b)["items"].([]any)) != 1 {
				t.Errorf("old list = %d %s, want the board", code, b)
			}
			for _, x := range [][2]string{{"GET", tree}, {"POST", folders}, {"PATCH", folders + "/" + f}, {"PUT", boardsURL + "/" + uid + "/folder"}} {
				if code, _, b := doAt(t, old, x[0], x[1], []byte(`{}`)); code != 404 && code != 405 {
					t.Errorf("old %s %s = %d %s, want 404 or 405", x[0], x[1], code, b)
				}
			}
			code, _, b = do(t, n, "DELETE", folders+"/"+f, nil)
			if m := obj(t, b); code != 200 || m["boards"] != float64(1) || m["parent"] != "root" {
				t.Errorf("delete the folder = %d %s", code, b)
			}
			if code, _, b := doAt(t, old, "DELETE", boardsURL+"/"+uid, nil, "If-Match", `"2"`); code != 204 {
				t.Errorf("old delete = %d %s", code, b)
			}
		})
	}
}
