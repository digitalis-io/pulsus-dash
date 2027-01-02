//go:build itest

package boards

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// Deleted boards (#990, SRF-092).

func (e *env) deletedAs(t *testing.T, rc *core.RequestCtx, q string) []core.DeletedBoard {
	t.Helper()
	out, next, err := e.svc.ListDeletedBoards(itestCtx(t), rc, core.DeletedBoardFilter{Q: q, Limit: 200})
	if err != nil || next != nil {
		t.Fatalf("deleted boards: %v, %v", next, err)
	}
	return out
}

func (e *env) deleteAs(t *testing.T, rc *core.RequestCtx, uid string) {
	t.Helper()
	b, err := e.svc.GetBoard(itestCtx(t), rc, uid)
	if err == nil {
		err = e.svc.DeleteBoard(itestCtx(t), rc, uid, b.ETag)
	}
	if err != nil {
		t.Fatalf("delete %s: %v", uid, err)
	}
}

// gone is a deleted board as the list has it: "title in place", then what is known beforehand.
func gone(b core.DeletedBoard) string {
	s := b.Title + " in " + strings.Join(append([]string{map[bool]string{false: "Shared", true: "Personal"}[b.Personal]}, b.Titles...), "/")
	if b.FolderGone != nil {
		s += ", gone " + strings.Join(b.FolderGone, "/")
	}
	if b.Private {
		s += ", private"
	}
	if b.LinkTaken {
		s += ", link taken"
	}
	if b.LinkOpens != nil {
		s += " by " + b.LinkOpens.Title
	}
	if b.DeletedBy == nil {
		s += ", by nobody"
	}
	return s
}

// back is what a return answered, in words.
func back(r core.BoardReturned, err error) string {
	var fe *core.FolderError
	switch {
	case err == nil:
		return fmt.Sprintf("%s in %s, changed %v, taken %v", r.Title, strings.Join(append([]string{r.Folder}, r.Titles...), "/"), r.Changed, r.LinkTaken)
	case errors.As(err, &fe):
		return fe.Pointer + " " + fe.Key
	case errors.Is(err, core.ErrVersionPrivate):
		return "private"
	case errors.Is(err, core.ErrBoardNotDeleted):
		return "not deleted"
	case errors.Is(err, core.ErrNotFound):
		return "not found"
	}
	return err.Error()
}

// itest:board-undelete (SRF-092).
func TestBoardUndelete(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, ben := itestCtx(t), e.someone(), e.someone()
		ok := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		shop := e.folderAs(t, ada, "Shop", core.RootFolder)
		pay := e.folderAs(t, ada, "Payments", shop)
		b := e.boardAs(t, ada, "Checkout", pay)
		e.saveAs(t, ada, b, titled(t, "Checkout 2"), "")
		e.saveAs(t, ada, b, titled(t, "Checkout 3"), "")
		ok(e.svc.SetStarred(ctx, ben, b, true))
		e.deleteAs(t, ada, b)

		got := e.deletedAs(t, ben, "")
		if len(got) != 1 || gone(got[0]) != "Checkout 3 in Shared/Shop/Payments" || got[0].UID != b || got[0].Folder != pay || got[0].DeletedBy.ID != ada.Actor.ID || got[0].DeletedAt.IsZero() {
			t.Fatalf("the list: %+v", got)
		}
		r, err := e.svc.ReturnBoard(ctx, ben, b, core.BoardReturn{})
		if s := back(r, err); s != "Checkout 3 in "+pay+"/Shop/Payments, changed true, taken false" || r.UID != b || r.Version != 3 || r.ETag != 5 {
			t.Fatalf("brought back: %s, %+v", s, r)
		}
		if h, err := e.svc.GetBoard(ctx, ada, b); err != nil || h.ETag != 5 || h.Title != "Checkout 3" {
			t.Errorf("the board: %+v, %v", h, err)
		}
		if s, _, err := e.svc.ListStarred(ctx, ben); err != nil || len(s) != 1 {
			t.Errorf("starred: %v, %v", s, err)
		}
		p := e.historyAs(t, ada, b, 0, 50)
		if numbers(p) != "3 2 1" || p.Board.Deleted || len(p.Events) != 2 || p.Events[0].Kind != "undelete" || p.Events[0].Author.ID != ben.Actor.ID || !slices.Equal(p.Events[0].To, []string{"Shop", "Payments"}) || p.Events[0].ToArea != "shared" {
			t.Errorf("its history: %+v", p)
		}
		if n := len(e.deletedAs(t, ben, "")); n != 0 {
			t.Errorf("%d boards are still deleted", n)
		}
		const last = "SELECT action || ' ' || coalesce(diff::text, 'none') FROM audit_events WHERE resource_id = $1 ORDER BY at DESC, id DESC LIMIT 1"
		if got := storetest.QueryString(t, e.db.SuperURL, last, b); got != "board.undelete none" {
			t.Errorf("the audit event: %s", got)
		}
		// Sent again.
		before := e.written(t)
		if r, err := e.svc.ReturnBoard(ctx, ben, b, core.BoardReturn{}); back(r, err) != "Checkout 3 in "+pay+"/Shop/Payments, changed false, taken false" || r.ETag != 5 {
			t.Errorf("sent again: %s", back(r, err))
		}
		if e.written(t) != before {
			t.Error("the second request wrote something")
		}
		live := e.boardAs(t, ada, "Live", core.RootFolder)
		if s := back(e.svc.ReturnBoard(ctx, ben, live, core.BoardReturn{})); s != "not deleted" {
			t.Errorf("a live board: %s", s)
		}
		ok(e.svc.MoveBoard(ctx, ada, b, core.BoardMove{Folder: shop}))
		if s := back(e.svc.ReturnBoard(ctx, ben, b, core.BoardReturn{})); s != "not deleted" {
			t.Errorf("a board that was moved since it came back: %s", s)
		}
		ok(e.svc.MoveBoard(ctx, ada, b, core.BoardMove{Folder: pay}))

		// The folder is deleted after the board, and then the one around it.
		e.deleteAs(t, ada, b)
		_, err = e.svc.DeleteFolder(ctx, ada, pay, core.FolderDelete{})
		ok(err)
		if got := gone(e.deletedAs(t, ben, "")[0]); got != "Checkout 3 in Shared/Shop, gone Shop/Payments" {
			t.Errorf("its folder gone: %s", got)
		}
		_, err = e.svc.DeleteFolder(ctx, ada, shop, core.FolderDelete{})
		ok(err)
		if got := gone(e.deletedAs(t, ben, "")[0]); got != "Checkout 3 in Shared, gone Shop/Payments" {
			t.Errorf("both folders gone: %s", got)
		}
		ops, mine := e.folderAs(t, ada, "Ops", core.RootFolder), e.folderAs(t, ben, "Mine", core.PersonalFolder)
		theirs := e.folderAs(t, ada, "Theirs", core.PersonalFolder)
		before = e.written(t)
		for folder, want := range map[string]string{"nope": "/folder boards.folder.unknown", pay: "/folder boards.folder.unknown", theirs: "/folder boards.folder.unknown", mine: "/folder boards.folder.area", core.PersonalFolder: "/folder boards.folder.area"} {
			if got := back(e.svc.ReturnBoard(ctx, ben, b, core.BoardReturn{Folder: folder})); got != want {
				t.Errorf("into %s: %s, want %s", folder, got, want)
			}
		}
		if e.written(t) != before {
			t.Error("a refused return wrote something")
		}
		if got := back(e.svc.ReturnBoard(ctx, ben, b, core.BoardReturn{Folder: ops})); got != "Checkout 3 in "+ops+"/Ops, changed true, taken false" {
			t.Errorf("into another folder: %s", got)
		}
		if got := storetest.QueryString(t, e.db.SuperURL, last, b); !strings.Contains(got, `"/folder"`) || !strings.Contains(got, ops) {
			t.Errorf("the audit event of a return into another folder: %s", got)
		}

		// Its uid went to another board.
		e.deleteAs(t, ada, b)
		if _, err := e.svc.CreateBoardAs(ctx, ada, titled(t, "Successor"), core.PersonalFolder, b); err != nil {
			t.Fatal(err)
		}
		if got := gone(e.deletedAs(t, ben, "")[0]); got != "Checkout 3 in Shared/Ops, link taken" {
			t.Errorf("its link taken, by a board that Ben may not see: %s", got)
		}
		d := e.deletedAs(t, ada, "")[0]
		if gone(d) != "Checkout 3 in Shared/Ops, link taken by Successor" || d.LinkOpens.UID != b || d.UID == b {
			t.Errorf("its link taken: %s, %+v", gone(d), d)
		}
		if s := back(e.svc.ReturnBoard(ctx, ben, b, core.BoardReturn{})); s != "not found" {
			t.Errorf("under the uid of the board that Ben may not see: %s", s)
		}
		for _, changed := range []bool{true, false} {
			if s := back(e.svc.ReturnBoard(ctx, ben, d.UID, core.BoardReturn{})); s != fmt.Sprintf("Checkout 3 in %s/Ops, changed %v, taken true", ops, changed) {
				t.Errorf("its link taken: %s", s)
			}
		}
		if p := e.historyAs(t, ben, d.UID, 0, 50); numbers(p) != "3 2 1" {
			t.Errorf("under its new uid: %s", numbers(p))
		}

		// A reader.
		reader := e.rc(e.org)
		reader.Actor, reader.Principal.Role = ben.Actor, core.RoleViewer
		e.deleteAs(t, ada, d.UID)
		if s := back(e.svc.ReturnBoard(ctx, reader, d.UID, core.BoardReturn{})); s != "not found" {
			t.Errorf("by a reader: %s", s)
		}
	})
}

// A return beside the deletion of its folder, and two returns at once: the board is never in a deleted folder, and comes back once.
func TestBoardUndeleteBeside(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, ben := itestCtx(t), e.someone(), e.someone()
		for i := range 12 {
			f := e.folderAs(t, ada, fmt.Sprint("F", i), core.RootFolder)
			b := e.boardAs(t, ada, fmt.Sprint("b", i), f)
			e.deleteAs(t, ada, b)
			var wg sync.WaitGroup
			run := func(do func()) {
				wg.Add(1)
				go func() { defer wg.Done(); do() }()
			}
			var changed [2]core.BoardReturned
			var errs [3]error
			for k := range changed {
				run(func() { changed[k], errs[k] = e.svc.ReturnBoard(ctx, ben, b, core.BoardReturn{}) })
			}
			run(func() { _, errs[2] = e.svc.DeleteFolder(ctx, ada, f, core.FolderDelete{}) })
			wg.Wait()
			if err := errors.Join(errs[2]); err != nil {
				t.Fatal(err)
			}
			n := 0
			for k := range changed {
				// The folder's deletion may have moved the board since it came back: then it isn't the last that happened.
				if errs[k] != nil && !errors.Is(errs[k], core.ErrBoardNotDeleted) {
					t.Fatal(errs[k])
				}
				if changed[k].Changed {
					n++
				}
			}
			if n != 1 {
				t.Errorf("it came back %d times", n)
			}
			if got := storetest.QueryString(t, e.db.SuperURL, "SELECT (b.deleted_at IS NULL)::text || ' ' || f.uid || ' ' || (SELECT count(*) FROM board_events e WHERE e.board_id = b.id AND e.kind = 'undelete') FROM boards b JOIN folders f ON f.id = b.folder_id WHERE b.uid = $1", b); got != "true root 1" {
				t.Errorf("the board: %s", got)
			}
		}
	})
}

// The board gets another uid, or comes back, while its return waits for it.
func TestBoardUndeleteAgain(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada := itestCtx(t), e.someone()
		for what, x := range map[string]struct{ sql, want string }{
			"another uid": {"UPDATE boards SET uid = 'x' || uid WHERE uid = $1", "not found"},
			"came back":   {"UPDATE boards SET deleted_at = NULL, delete_event = NULL WHERE uid = $1", "not deleted"},
			"another folder": {"UPDATE boards SET folder_id = (SELECT id FROM folders WHERE title = 'To') WHERE uid = $1",
				"b in to/To, changed true, taken false"},
		} {
			if what == "another folder" {
				if _, err := e.svc.CreateFolderAs(ctx, ada, "To", core.RootFolder, "to"); err != nil {
					t.Fatal(err)
				}
			}
			b := e.boardAs(t, ada, "b", core.RootFolder)
			e.deleteAs(t, ada, b)
			free := storetest.InTx(t, e.db.SuperURL, x.sql, b)
			done := make(chan string, 1)
			go func() { done <- back(e.svc.ReturnBoard(ctx, ada, b, core.BoardReturn{})) }()
			lockWaiters(t, e, 1)
			free()
			if got := <-done; got != x.want {
				t.Errorf("%s: %s, want %s", what, got, x.want)
			}
		}
	})
}

// The list: whose, in which order, in pages and by title.
func TestDeletedBoards(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, ben, local := itestCtx(t), e.someone(), e.someone(), e.rc(e.org)
		account := e.rc(e.org)
		account.Actor = core.Actor{Kind: core.ActorServiceAccount, ID: uuid.New()}
		drafts := e.folderAs(t, ada, "Drafts", core.PersonalFolder)
		var want []string
		for i := range 7 {
			title := fmt.Sprintf("Shop %d_%%", i)
			b := e.boardAs(t, ada, title, core.RootFolder)
			e.deleteAs(t, ada, b)
			want = append(want, title)
		}
		slices.Reverse(want)
		// Three of one moment.
		storetest.Exec(t, e.db.SuperURL, "UPDATE boards SET deleted_at = (SELECT deleted_at FROM boards WHERE title LIKE 'Shop 3%') WHERE title LIKE 'Shop 2%' OR title LIKE 'Shop 4%'")
		e.deleteAs(t, ada, e.boardAs(t, ada, "Ada's", drafts))
		e.deleteAs(t, local, e.boardAs(t, local, "of all", core.PersonalFolder))

		list := func(rc *core.RequestCtx, q string) string {
			var out []string
			for _, b := range e.deletedAs(t, rc, q) {
				out = append(out, gone(b))
			}
			return strings.Join(out, "; ")
		}
		if got := list(ada, "ADA"); got != "Ada's in Personal/Drafts" {
			t.Errorf("Ada finds %s", got)
		}
		if got := list(local, "of"); got != "of all in Personal" {
			t.Errorf("while sign-in is off: %s", got)
		}
		for _, rc := range []*core.RequestCtx{ben, account} {
			if n := len(e.deletedAs(t, rc, "")); n != 7 {
				t.Errorf("%s sees %d", rc.Actor.Kind, n)
			}
		}
		if got := list(ben, "5_%"); got != "Shop 5_% in Shared" {
			t.Errorf("a search by what is a pattern elsewhere: %s", got)
		}
		if got := list(ben, "%5"); got != "" {
			t.Errorf("a search is no pattern: %s", got)
		}
		for _, size := range []int{1, 2, 3, 7, 8} {
			var got []string
			f := core.DeletedBoardFilter{Limit: size}
			for {
				items, next, err := e.svc.ListDeletedBoards(ctx, ben, f)
				if err != nil || next != nil && len(items) != size {
					t.Fatalf("a page of %d: %d, %v", size, len(items), err)
				}
				for _, b := range items {
					got = append(got, b.Title)
				}
				if f.After = next; next == nil {
					break
				}
			}
			all := slices.Clone(got)
			slices.Sort(all)
			if len(slices.Compact(all)) != 7 || got[0] != want[0] || got[6] != want[6] {
				t.Errorf("in pages of %d: %v", size, got)
			}
		}
		// A deletion without an event names nobody.
		storetest.Exec(t, e.db.SuperURL, "UPDATE boards SET delete_event = NULL WHERE title LIKE 'Shop 6%'")
		if got := list(ben, "Shop 6"); got != "Shop 6_% in Shared, by nobody" {
			t.Errorf("without an event: %s", got)
		}
	})
}

// What was deleted in Personal comes back there, for its owner alone, and says so to nobody.
func TestBoardUndeletePrivate(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, ben := itestCtx(t), e.someone(), e.someone()
		drafts := e.folderAs(t, ada, "Drafts", core.PersonalFolder)
		b := e.boardAs(t, ada, "a", drafts)
		e.deleteAs(t, ada, b)
		if s := back(e.svc.ReturnBoard(ctx, ben, b, core.BoardReturn{})); s != "not found" {
			t.Errorf("by Ben: %s", s)
		}
		if s := back(e.svc.ReturnBoard(ctx, ada, b, core.BoardReturn{Folder: core.RootFolder})); s != "/folder boards.folder.area" {
			t.Errorf("into Shared: %s", s)
		}
		if s := back(e.svc.ReturnBoard(ctx, ada, b, core.BoardReturn{Folder: core.PersonalFolder})); s != "a in personal, changed true, taken false" {
			t.Errorf("by Ada: %s", s)
		}
		a := " by " + who(ada)
		if got := e.events(t, b); !slices.Equal(got, []string{"delete@1 personal > private" + a, "undelete@1 > personal private" + a}) {
			t.Errorf("its events: %v", got)
		}
		one := int64(1)
		if err := e.svc.MoveBoard(ctx, ada, b, core.BoardMove{Folder: core.RootFolder, Shares: &one}); err != nil {
			t.Fatal(err)
		}
		if p := e.historyAs(t, ben, b, 0, 50); len(p.Events) != 1 || p.Events[0].Kind != "move" {
			t.Errorf("Ben sees what happened in private: %+v", p.Events)
		}
		if got := storetest.QueryString(t, e.db.SuperURL, "SELECT string_agg(o->>'op' || ' ' || (o->>'path'), ', ') FROM audit_events, jsonb_array_elements(diff) o WHERE action = 'board.undelete'"); got != "test /folder, replace /folder" {
			t.Errorf("the audit log says where: %s", got)
		}
	})
}

// What was deleted in private and came to Shared with its folder is in nobody else's list, and comes back only with a word, as everybody sees it then: after a leaver's area was
// shared, was emptied and then shared, and after an older server shared the folder.
func TestBoardUndeleteShows(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, cleo, ada, cy := itestCtx(t), e.someone(), e.someone(), e.someone()
		storetest.Exec(t, e.db.SuperURL, "INSERT INTO users (org_id, id, email, display_name, role, active) VALUES ($1, $2, 'cleo@example.org', 'Cleo', 'editor', false)", uuid.UUID(e.org), cleo.Actor.ID)
		leaver := func(share bool) {
			t.Helper()
			if err := e.svc.db.Tx(store.WithViewer(ctx, ada.Actor.ID), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				u := core.User{ID: cleo.Actor.ID, Name: "Cleo"}
				if !share {
					_, err := e.svc.DeleteLeaver(ctx, tx, u)
					return err
				}
				_, err := e.svc.ShareLeaver(ctx, tx, ada.Actor, u)
				return err
			}); err != nil {
				t.Fatal(err)
			}
		}
		for what, hide := range map[string]func(b, folder string){
			"a leaver":                func(b, _ string) { e.deleteAs(t, cleo, b); leaver(true) },
			"a leaver's emptied area": func(string, string) { leaver(false); leaver(true) },
			"a folder by an older one": func(b, folder string) {
				e.deleteAs(t, cleo, b)
				storetest.Exec(t, e.db.SuperURL, "UPDATE folders SET parent_id = (SELECT id FROM folders WHERE uid = 'root'), path = '/' || uid || '/' WHERE uid = $1", folder)
				storetest.Exec(t, e.db.SuperURL, "UPDATE boards SET shared_version = head_version WHERE uid = $1", b)
			},
		} {
			f := e.folderAs(t, cleo, "Of "+what, core.PersonalFolder)
			b := e.boardAs(t, cleo, "v1", f)
			e.saveAs(t, cleo, b, titled(t, "SECRET"), "")
			hide(b, f)
			for _, rc := range []*core.RequestCtx{ada, cy} {
				if got := e.deletedAs(t, rc, "SECRET"); len(got) != 0 {
					t.Errorf("%s: somebody else's list has %+v", what, got)
				}
				if got := back(e.svc.ReturnBoard(ctx, rc, b, core.BoardReturn{ShowPrivate: true})); got != "not found" {
					t.Errorf("%s: brought back by somebody else: %s", what, got)
				}
			}
			if got := e.deletedAs(t, cleo, "SECRET"); len(got) != 1 || !got[0].Private || got[0].Personal {
				t.Errorf("%s: Cleo's list: %+v", what, got)
			}
			before := e.written(t)
			for _, r := range []core.BoardReturn{{}, {Folder: core.RootFolder}} {
				if got := back(e.svc.ReturnBoard(ctx, cleo, b, r)); got != "private" {
					t.Errorf("%s: without a word: %s", what, got)
				}
			}
			if e.written(t) != before {
				t.Errorf("%s: a refusal wrote something", what)
			}
			if got := back(e.svc.ReturnBoard(ctx, cleo, b, core.BoardReturn{Folder: core.RootFolder, ShowPrivate: true})); got != "SECRET in root, changed true, taken false" {
				t.Errorf("%s: with a word: %s", what, got)
			}
			if got := numbers(e.historyAs(t, cy, b, 0, 50)); got != "2b" {
				t.Errorf("%s: Cy sees %s", what, got)
			}
			// Everybody's now: once deleted in Shared, it asks no more.
			e.deleteAs(t, cy, b)
			if got := e.deletedAs(t, ada, "SECRET"); len(got) != 1 || got[0].Private {
				t.Errorf("%s: deleted in Shared: %+v", what, got)
			}
			if got := back(e.svc.ReturnBoard(ctx, ada, b, core.BoardReturn{})); got != "SECRET in root, changed true, taken false" {
				t.Errorf("%s: deleted in Shared: %s", what, got)
			}
			if err := e.svc.DeleteBoard(ctx, ada, b, storetest.QueryInt(t, e.db.SuperURL, "SELECT etag FROM boards WHERE uid = $1", b)); err != nil {
				t.Fatal(err)
			}
			storetest.Exec(t, e.db.SuperURL, "UPDATE boards SET title = 'done' WHERE uid = $1", b)
		}
		// In her own Personal nobody is asked.
		b := e.boardAs(t, cleo, "mine", core.PersonalFolder)
		e.deleteAs(t, cleo, b)
		if got := e.deletedAs(t, cleo, "mine"); len(got) != 1 || got[0].Private {
			t.Errorf("in Personal: %+v", got)
		}
		if got := back(e.svc.ReturnBoard(ctx, cleo, b, core.BoardReturn{})); got != "mine in personal, changed true, taken false" {
			t.Errorf("in Personal: %s", got)
		}
	})
}

// (f) of itest:board-history-cases: returned, then deleted by an older server, which writes no event: it is listed without a name, and comes back.
func TestBoardUndeleteOfOlderServer(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, ben := itestCtx(t), e.someone(), e.someone()
		b := e.boardAs(t, ada, "f", core.RootFolder)
		e.deleteAs(t, ada, b)
		if s := back(e.svc.ReturnBoard(ctx, ada, b, core.BoardReturn{})); s != "f in root, changed true, taken false" {
			t.Fatal(s)
		}
		storetest.Exec(t, e.db.SuperURL, "UPDATE boards SET deleted_at = now(), etag = etag + 1, links_gone = true WHERE uid = $1", b)
		if got := e.deletedAs(t, ben, ""); len(got) != 1 || gone(got[0]) != "f in Shared, by nobody" {
			t.Errorf("the list: %+v", got)
		}
		if s := back(e.svc.ReturnBoard(context.WithoutCancel(ctx), ben, b, core.BoardReturn{})); s != "f in root, changed true, taken false" {
			t.Errorf("brought back: %s", s)
		}
	})
}

// A deletion without an event, by an older server or from before the events, and another board that got the uid: the list and the answer say so all the same.
func TestBoardUndeleteLinkTakenWithoutEvent(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada := itestCtx(t), e.someone()
		const older = "UPDATE boards SET deleted_at = now(), etag = etag + 1 WHERE uid = $1"
		for what, prepare := range map[string]func(b string){
			"no event at all": func(string) {},
			"moved before": func(b string) {
				if err := e.svc.MoveBoard(ctx, ada, b, core.BoardMove{Folder: e.folderAs(t, ada, "F", core.RootFolder)}); err != nil {
					t.Error(err)
				}
			},
			"came back before": func(b string) {
				e.deleteAs(t, ada, b)
				if s := back(e.svc.ReturnBoard(ctx, ada, b, core.BoardReturn{})); !strings.HasSuffix(s, "changed true, taken false") {
					t.Errorf("came back before: %s", s)
				}
			},
		} {
			b := e.boardAs(t, ada, what, core.RootFolder)
			prepare(b)
			storetest.Exec(t, e.db.SuperURL, older, b)
			if d := e.deletedAs(t, ada, what)[0]; d.LinkTaken || d.LinkOpens != nil {
				t.Errorf("%s: before: %+v", what, d)
			}
			if _, err := e.svc.CreateBoardAs(ctx, ada, titled(t, "Successor"), core.RootFolder, b); err != nil {
				t.Fatal(err)
			}
			d := e.deletedAs(t, ada, what)[0]
			if !d.LinkTaken || d.LinkOpens == nil || d.LinkOpens.UID != b || d.LinkOpens.Title != "Successor" {
				t.Errorf("%s: the list: %+v", what, d)
			}
			for _, changed := range []bool{true, false} {
				if r, err := e.svc.ReturnBoard(ctx, ada, d.UID, core.BoardReturn{}); err != nil || r.Changed != changed || !r.LinkTaken {
					t.Errorf("%s: brought back: %+v, %v", what, r, err)
				}
			}
			// Its new uid is its own: deleted once more without an event, nothing is taken.
			storetest.Exec(t, e.db.SuperURL, older, d.UID)
			if d := e.deletedAs(t, ada, what)[0]; d.LinkTaken {
				t.Errorf("%s: deleted under its new uid: %+v", what, d)
			}
			for _, changed := range []bool{true, false} {
				if r, err := e.svc.ReturnBoard(ctx, ada, d.UID, core.BoardReturn{}); err != nil || r.Changed != changed || r.LinkTaken {
					t.Errorf("%s: brought back under its new uid: %+v, %v", what, r, err)
				}
			}
		}
	})
}
