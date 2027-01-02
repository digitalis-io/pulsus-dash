//go:build itest

package boards

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:audit-subjects (T11-017), of boards and folders: every entry has the id of what it is about, uid.free that of the one that gave the uid
// up, and the version when the change made one.
func TestAuditSubjects(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			do := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			ids := map[uuid.UUID]string{uuid.Nil: "nothing"}
			name := func(table, uid, as string) {
				t.Helper()
				ids[uuid.MustParse(storetest.QueryString(t, e.db.SuperURL, "SELECT id::text FROM "+table+" WHERE uid = $1", uid))] = as
			}
			create := func() error {
				_, err := e.svc.CreateBoardAs(ctx, rc, titled(t, "One"), core.RootFolder, "b")
				return err
			}
			folder := func(title string) error {
				_, err := e.svc.CreateFolderAs(ctx, rc, title, core.RootFolder, "f")
				return err
			}
			do(folder("F"))
			name("folders", "f", "first folder")
			other := e.folder(t, "Other", core.RootFolder)
			name("folders", other, "other folder")
			do(create())
			name("boards", "b", "first board")
			_, err := e.svc.SaveBoard(ctx, rc, "b", 1, titled(t, "Two"), "")
			do(err)
			_, err = e.svc.RestoreBoardVersion(ctx, rc, "b", 1, 2, core.BoardRestore{})
			do(err)
			do(e.svc.MoveBoard(ctx, rc, "b", core.BoardMove{Folder: "f"}))
			do(e.svc.MoveBoard(ctx, rc, "b", core.BoardMove{Folder: core.PersonalFolder, Confirm: true}))
			do(e.svc.MoveBoard(ctx, rc, "b", core.BoardMove{Folder: "f"}))
			e.deleteAs(t, rc, "b")
			_, err = e.svc.ReturnBoard(ctx, rc, "b", core.BoardReturn{})
			do(err)
			e.deleteAs(t, rc, "b")
			do(create())
			name("boards", "b", "second board")
			_, err = e.svc.UpdateFolder(ctx, rc, "f", core.FolderChange{Title: ptr("G"), Parent: &other})
			do(err)
			_, err = e.svc.UpdateFolder(ctx, rc, "f", core.FolderChange{Parent: ptr(core.PersonalFolder), Confirm: true})
			do(err)
			_, err = e.svc.DeleteFolder(ctx, rc, "f", core.FolderDelete{})
			do(err)
			do(folder("Again"))
			name("folders", "f", "second folder")
			var got []string
			for _, a := range storetest.AuditEntries(t, e.db.SuperURL, e.org) {
				got = append(got, fmt.Sprintf("%s: %s, %d", a.Action, ids[a.Subject], a.Version))
			}
			want := []string{"folder.create: first folder, 0", "folder.create: other folder, 0", "board.create: first board, 1", "board.update: first board, 2",
				"board.restore: first board, 3", "board.move: first board, 0", "board.move: first board, 0", "board.move: first board, 0", "board.delete: first board, 0", "board.undelete: first board, 0",
				"board.delete: first board, 0", "board.uid.free: first board, 0", "board.create: second board, 1",
				"folder.rename: first folder, 0", "folder.move: first folder, 0", "folder.move: first folder, 0", "folder.delete: first folder, 0", "folder.uid.free: first folder, 0", "folder.create: second folder, 0"}
			if !slices.Equal(got, want) {
				t.Errorf("entries:\n%q\nwant\n%q", got, want)
			}
			if n := storetest.BrokenAudit(t, e.db.SuperURL, e.org, store.AuditHash); n != 0 {
				t.Errorf("%d don't verify", n)
			}
		})
	}
}

// itest:audit-hash-stored (T11-017), of a board: one with numbers that jsonb writes in another way is saved and deleted, and its entries hold.
func TestAuditSmallNumbers(t *testing.T) {
	raw, err := os.ReadFile("../../../api/fixtures/board-spec/v2-threshold-bounds.json")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "1e-9") {
		t.Fatal("the fixture has no small number any more")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			if _, err := e.svc.CreateBoardAs(ctx, rc, titled(t, "One"), core.RootFolder, "b"); err != nil {
				t.Fatal(err)
			}
			if _, err := e.svc.SaveBoard(ctx, rc, "b", 1, raw, ""); err != nil {
				t.Fatal(err)
			}
			e.deleteAs(t, rc, "b")
			if n := storetest.BrokenAudit(t, e.db.SuperURL, e.org, store.AuditHash); n != 0 {
				t.Errorf("%d don't verify", n)
			}
		})
	}
}
