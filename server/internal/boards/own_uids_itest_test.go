//go:build itest

package boards

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// taken is what a create that asked for a uid hears: "" for a success, "taken" with the uid when it is told.
func taken(t *testing.T, err error) string {
	t.Helper()
	var ue *core.UIDTakenError
	switch {
	case err == nil:
		return ""
	case errors.As(err, &ue):
		return strings.TrimSpace("taken " + ue.UID)
	}
	t.Errorf("unexpected: %v", err)
	return "error"
}

// itest:own-uid-board: a board under the caller's uid; a second create of it; and what a deleted board leaves to the next one of
// its uid, which is nothing but an ETag that goes on.
func TestOwnUIDBoard(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			create := func(title string) (core.Board, error) {
				return e.svc.CreateBoardAs(ctx, rc, titled(t, title), core.RootFolder, "checkout")
			}
			first, err := create("Old secret")
			if err != nil || first.UID != "checkout" || first.Version != 1 || first.ETag != 1 {
				t.Fatalf("create = %+v, %v", first, err)
			}
			before := e.rows(t)
			if _, err := create("Another"); taken(t, err) != "taken checkout" {
				t.Errorf("a second create: %v", err)
			}
			if after := e.rows(t); after != before {
				t.Errorf("the refused create wrote\n%s\nto\n%s", before, after)
			}
			if err := e.svc.SetStarred(ctx, rc, "checkout", true); err != nil {
				t.Fatal(err)
			}
			if err := e.svc.RecordView(ctx, rc, "checkout", nil); err != nil {
				t.Fatal(err)
			}
			saved, err := e.svc.SaveBoard(ctx, rc, "checkout", 1, titled(t, "Old secret 2"), "")
			if err != nil {
				t.Fatal(err)
			}
			if err := e.svc.DeleteBoard(ctx, rc, "checkout", saved.Board.ETag); err != nil {
				t.Fatal(err)
			}
			oldID := storetest.QueryString(t, e.db.SuperURL, "SELECT id::text FROM boards WHERE uid = 'checkout'")

			again, err := create("New")
			if err != nil || again.UID != "checkout" || again.Title != "New" || again.Version != 1 || again.ETag != 4 {
				t.Fatalf("after the deletion: %+v, %v; want version 1, ETag 4", again.BoardSummary, err)
			}
			// Whoever has the deleted board open can't write over the new one.
			for _, etag := range []int64{1, 2, 3} {
				var ce *core.ConflictError
				if _, err := e.svc.SaveBoard(ctx, rc, "checkout", etag, titled(t, "Old tab"), ""); !errors.As(err, &ce) {
					t.Errorf("a save with the old ETag %d: %v, want a conflict", etag, err)
				}
			}
			stars, _, _ := e.svc.ListStarred(ctx, rc)
			recent, _, _ := e.svc.ListRecent(ctx, rc, 50)
			if len(stars)+len(recent) != 0 {
				t.Errorf("the new board has the old one's star or view: %v %v", stars, recent)
			}
			if got := storetest.QueryString(t, e.db.SuperURL, `SELECT count(*) || ' ' || count(*) FILTER (WHERE v.spec::text LIKE '%secret%') FROM board_versions v
				JOIN boards b ON b.id = v.board_id WHERE b.uid = 'checkout'`); got != "1 0" {
				t.Errorf("versions of the new board, with the old spec: %s, want 1 0", got)
			}
			if got := storetest.QueryString(t, e.db.SuperURL, "SELECT (uid ~ '^[0-9a-z]{14}$') || ' ' || (deleted_at IS NOT NULL) || ' ' || head_version FROM boards WHERE id = $1::uuid", oldID); got != "true true 2" {
				t.Errorf("the deleted row: %s, want a random uid, deleted, version 2", got)
			}
			if got := storetest.QueryString(t, e.db.SuperURL, "SELECT string_agg(action, ' ' ORDER BY at, id) FROM audit_events WHERE resource_id = 'checkout'"); got != "board.create board.update board.delete board.uid.free board.create" {
				t.Errorf("audit: %s", got)
			}
			if b, err := e.svc.CreateBoardAs(ctx, rc, titled(t, "In no folder"), "nowhere", "other"); refusal(err) != "/folder boards.folder.unknown" {
				t.Errorf("an unknown folder: %+v, %v", b.BoardSummary, err)
			}
		})
	}
}

// itest:own-uid-private: a uid that is in use where the caller can't see is taken, and no more is said, also when what has it is
// deleted; nothing private changes or comes back.
func TestOwnUIDOutOfSight(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, u1, u2 := itestCtx(t), e.someone(), e.someone()
			program := e.rc(e.org)
			program.Actor = core.Actor{Kind: core.ActorServiceAccount, ID: uuid.New(), Name: "terraform"}
			board := func(rc *core.RequestCtx, in, uid string) string {
				_, err := e.svc.CreateBoardAs(ctx, rc, titled(t, "Private "+uid), in, uid)
				return taken(t, err)
			}
			folder := func(rc *core.RequestCtx, in, uid string) string {
				_, err := e.svc.CreateFolderAs(ctx, rc, "Private "+uid, in, uid)
				return taken(t, err)
			}
			for _, uid := range []string{"live", "gone"} {
				if got := board(u1, core.PersonalFolder, uid) + folder(u1, core.PersonalFolder, uid); got != "" {
					t.Fatal(got)
				}
			}
			if err := e.svc.DeleteBoard(ctx, u1, "gone", 1); err != nil {
				t.Fatal(err)
			}
			if _, err := e.svc.DeleteFolder(ctx, u1, "gone", core.FolderDelete{}); err != nil {
				t.Fatal(err)
			}
			before := e.rows(t)
			for _, rc := range []*core.RequestCtx{u2, program} {
				for _, uid := range []string{"live", "gone"} {
					if b, f := board(rc, core.RootFolder, uid), folder(rc, core.RootFolder, uid); b != "taken" || f != "taken" {
						t.Errorf("%s asks for %s: %q, %q; want taken and no uid", rc.Actor.Kind, uid, b, f)
					}
				}
			}
			if after := e.rows(t); after != before {
				t.Errorf("the refused creates wrote\n%s\nto\n%s", before, after)
			}
			// Their owner sees them, wherever the new one goes, and gets the uid of the deleted ones back.
			if b, f := board(u1, core.RootFolder, "live"), folder(u1, core.RootFolder, "live"); b != "taken live" || f != "taken live" {
				t.Errorf("the owner: %q, %q", b, f)
			}
			if got := board(u1, core.RootFolder, "gone") + folder(u1, core.RootFolder, "gone"); got != "" {
				t.Errorf("the owner's deleted ones: %q", got)
			}
			if got := storetest.QueryString(t, e.db.SuperURL, "SELECT count(*) || ' ' || count(diff) FROM audit_events WHERE action LIKE '%.uid.free'"); got != "2 0" {
				t.Errorf("audit of the freed private uids, with a diff: %s, want 2 0", got)
			}
			// The uid behind an area is in no answer: whoever guesses it hears no more.
			root := storetest.QueryString(t, e.db.SuperURL, "SELECT uid FROM folders WHERE owner_id = $1::uuid AND parent_id IS NULL", u1.Actor.ID.String())
			if got := folder(u1, core.RootFolder, root); got != "taken" {
				t.Errorf("the uid of the area's root: %q", got)
			}
		})
	}
}

// itest:own-uid-race: of two creates at once one gets the uid, that of a new thing and that of a deleted one.
func TestOwnUIDRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			make2 := func(what string, one func(context.Context) error) {
				t.Helper()
				got := make([]string, 4)
				var wg sync.WaitGroup
				for i := range got {
					wg.Go(func() { got[i] = taken(t, one(ctx)) })
				}
				wg.Wait()
				slices.Sort(got)
				if got[0] != "" || got[1] != "taken x" || got[3] != "taken x" {
					t.Errorf("%s: %q, want one success", what, got)
				}
			}
			for round := range 5 {
				make2("board", func(ctx context.Context) error {
					_, err := e.svc.CreateBoardAs(ctx, rc, titled(t, "B"), core.RootFolder, "x")
					return err
				})
				make2("folder", func(ctx context.Context) error {
					_, err := e.svc.CreateFolderAs(ctx, rc, "F", core.RootFolder, "x")
					return err
				})
				b, err := e.svc.GetBoard(ctx, rc, "x")
				if err != nil || b.ETag != int64(2*round+1) {
					t.Fatalf("round %d: ETag %d, %v", round, b.ETag, err)
				}
				if err := e.svc.DeleteBoard(ctx, rc, "x", b.ETag); err != nil {
					t.Fatal(err)
				}
				if _, err := e.svc.DeleteFolder(ctx, rc, "x", core.FolderDelete{IfEmpty: true}); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

// itest:own-uid-folder: a folder under the caller's uid, and what a deleted one leaves behind: no board, no folder and no rule.
func TestOwnUIDFolder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			create := func(title, parent, uid string) (core.Folder, error) {
				return e.svc.CreateFolderAs(ctx, rc, title, parent, uid)
			}
			for _, uid := range []string{core.RootFolder, core.PersonalFolder} {
				if _, err := create("Area", core.RootFolder, uid); refusal(err) != "/uid folders.uid.reserved" {
					t.Errorf("uid %s: %v", uid, err)
				}
			}
			first, err := create("Shop", core.RootFolder, "shop")
			if err != nil || first.UID != "shop" {
				t.Fatalf("create = %+v, %v", first, err)
			}
			// The same create again hears of the uid, not of the title.
			if _, err := create("Shop", core.RootFolder, "shop"); taken(t, err) != "taken shop" {
				t.Errorf("a second create: %v", err)
			}
			var fe *core.FolderError
			if _, err := create("SHOP", core.RootFolder, "other"); !errors.As(err, &fe) || fe.Key != core.FolderTitleTaken || fe.UID != "shop" {
				t.Errorf("the title under another uid: %v, want taken by shop", err)
			}
			below, board := e.folder(t, "Below", "shop"), e.boardIn(t, "In shop", "shop")
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
				SELECT org_id, gen_random_uuid(), 'r-1', id, gen_random_uuid(), 'r', 'threshold', 1, 1, 0 FROM folders WHERE uid = 'shop'`)
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
				SELECT org_id, id, 1, '{"title":"r","ownerTeam":"a"}', 1, sha256('r'), 'local', 'ui' FROM alert_rules`)
			if _, err := e.svc.DeleteFolder(ctx, rc, "shop", core.FolderDelete{}); err != nil {
				t.Fatal(err)
			}
			again, err := create("Shop 2", core.RootFolder, "shop")
			if err != nil || again.UID != "shop" || again.ETag == first.ETag {
				t.Fatalf("after the deletion: %+v, %v", again, err)
			}
			if at, up := e.folderOf(t, board.UID), e.tree(t, e.org).Folders; at != core.RootFolder || len(up) != 2 || up[0].UID != below || up[0].Parent != core.RootFolder {
				t.Errorf("the board is in %s, the folders are %+v", at, up)
			}
			if got := storetest.QueryString(t, e.db.SuperURL, "SELECT f.uid FROM alert_rules r JOIN folders f ON f.id = r.folder_id"); got != core.RootFolder {
				t.Errorf("the rule of the deleted folder is in %s", got)
			}
			if got := storetest.QueryString(t, e.db.SuperURL, "SELECT string_agg((uid = 'shop') || ' ' || (path = '/' || uid || '/') || ' ' || (deleted_at IS NULL), ', ' ORDER BY id) FROM folders WHERE title LIKE 'Shop%'"); got != "false true false, true true true" {
				t.Errorf("both rows: %s", got)
			}
			// The new one moves with its own contents only.
			e.folder(t, "Sub", "shop")
			if _, err := e.svc.UpdateFolder(ctx, rc, "shop", core.FolderChange{Parent: &below}); err != nil {
				t.Fatal(err)
			}
			if got := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM folders WHERE path LIKE '/"+below+"/shop/%'"); got != 2 {
				t.Errorf("%d folders moved, want 2", got)
			}
		})
	}
}

// itest:folder-etag: the ETag tells a folder's title and place, not its contents; a stale one refuses; ifEmpty says only that something
// is there.
func TestFolderConditions(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			made, err := e.svc.CreateFolder(ctx, rc, "Shop", core.RootFolder)
			if err != nil {
				t.Fatal(err)
			}
			get := func() core.Folder {
				t.Helper()
				f, err := e.svc.GetFolder(ctx, rc, made.UID)
				if err != nil {
					t.Fatal(err)
				}
				return f
			}
			if got := get(); got != made || len(made.ETag) != 16 {
				t.Errorf("read %+v, created %+v", got, made)
			}
			for _, uid := range []string{core.RootFolder, core.PersonalFolder, "nope"} {
				if _, err := e.svc.GetFolder(ctx, rc, uid); !errors.Is(err, core.ErrFolderNotFound) {
					t.Errorf("get %s: %v", uid, err)
				}
			}
			board := e.boardIn(t, "B", made.UID)
			if get() != made {
				t.Error("a board in it changed the folder's ETag")
			}
			same, err := e.svc.UpdateFolder(ctx, rc, made.UID, core.FolderChange{Title: ptr("Shop"), IfMatch: made.ETag})
			if err != nil || same != made {
				t.Errorf("the same title: %+v, %v", same, err)
			}
			renamed, err := e.svc.UpdateFolder(ctx, rc, made.UID, core.FolderChange{Title: ptr("Shops"), IfMatch: made.ETag})
			if err != nil || renamed.ETag == made.ETag || get() != renamed {
				t.Errorf("renamed: %+v, %v", renamed, err)
			}
			stale := func(what string, err error) {
				t.Helper()
				var fc *core.FolderConflictError
				if !errors.As(err, &fc) || fc.Current != renamed {
					t.Errorf("%s with the old ETag: %v", what, err)
				}
			}
			_, err = e.svc.UpdateFolder(ctx, rc, made.UID, core.FolderChange{Title: ptr("X"), IfMatch: made.ETag})
			stale("change", err)
			_, err = e.svc.DeleteFolder(ctx, rc, made.UID, core.FolderDelete{IfMatch: made.ETag})
			stale("delete", err)

			empty := func() error {
				_, err := e.svc.DeleteFolder(ctx, rc, made.UID, core.FolderDelete{IfEmpty: true})
				return err
			}
			refused := func(what string) {
				t.Helper()
				before := e.rows(t)
				if err := empty(); !errors.Is(err, core.ErrFolderNotEmpty) || e.rows(t) != before {
					t.Errorf("with %s: %v", what, err)
				}
			}
			refused("a board")
			if err := e.svc.DeleteBoard(ctx, rc, board.UID, 1); err != nil {
				t.Fatal(err)
			}
			sub := e.folder(t, "Sub", made.UID)
			refused("a folder")
			if _, err := e.svc.DeleteFolder(ctx, rc, sub, core.FolderDelete{IfEmpty: true}); err != nil {
				t.Fatal(err)
			}
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
				SELECT org_id, gen_random_uuid(), 'r-1', id, gen_random_uuid(), 'r', 'threshold', 1, 1, 0 FROM folders WHERE uid = $1`, made.UID)
			refused("an alert rule")
			storetest.Exec(t, e.db.SuperURL, "UPDATE alert_rules SET deleted_at = now()")
			// Deleted boards, folders and rules are nothing.
			if err := empty(); err != nil {
				t.Errorf("empty: %v", err)
			}
		})
	}
}

// itest:folder-if-empty-race: a board that is on its way into the folder isn't missed.
func TestFolderIfEmptyWaits(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			f := e.folder(t, "F", core.RootFolder)
			in, out := make(chan struct{}), make(chan struct{})
			slow := New(e.svc.db, nil)
			slow.SetAfterInsert(func() { close(in); <-out })
			made := make(chan error, 1)
			go func() {
				_, err := slow.CreateBoardIn(ctx, rc, titled(t, "B"), f)
				made <- err
			}()
			<-in
			gone := make(chan error, 1)
			go func() {
				_, err := e.svc.DeleteFolder(ctx, rc, f, core.FolderDelete{IfEmpty: true})
				gone <- err
			}()
			for i := 0; storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()") == 0; i++ {
				if i > 1500 {
					t.Fatal("the delete doesn't wait for the board")
				}
				time.Sleep(10 * time.Millisecond)
			}
			close(out)
			if err := <-made; err != nil {
				t.Fatal(err)
			}
			if err := <-gone; !errors.Is(err, core.ErrFolderNotEmpty) {
				t.Errorf("the delete: %v, want not empty", err)
			}
		})
	}
}
