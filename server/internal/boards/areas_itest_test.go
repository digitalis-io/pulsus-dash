//go:build itest

package boards

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The areas Shared and Personal (#879, IA-029). The product has one principal until people sign in, so
// these tests put users of their own into the request context.

// someone is a request of a new user.
func (e *env) someone() *core.RequestCtx {
	rc := e.rc(e.org)
	rc.Actor = core.Actor{Kind: core.ActorUser, ID: uuid.New(), Name: "Someone"}
	return rc
}

func (e *env) folderAs(t *testing.T, rc *core.RequestCtx, title, parent string) string {
	t.Helper()
	f, err := e.svc.CreateFolder(itestCtx(t), rc, title, parent)
	if err != nil {
		t.Fatalf("folder %q in %s: %v", title, parent, err)
	}
	return f.UID
}

func (e *env) boardAs(t *testing.T, rc *core.RequestCtx, title, folder string) string {
	t.Helper()
	b, err := e.svc.CreateBoardIn(itestCtx(t), rc, titled(t, title), folder)
	if err != nil {
		t.Fatalf("board %q in %s: %v", title, folder, err)
	}
	return b.UID
}

func (e *env) treeAs(t *testing.T, rc *core.RequestCtx) core.BoardTree {
	t.Helper()
	tr, err := e.svc.Tree(itestCtx(t), rc)
	if err != nil {
		t.Fatalf("tree: %v", err)
	}
	return tr
}

// owners is every folder's title with its owner's id, or "shared", and the area of its root by its path.
func (e *env) owners(t *testing.T) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, r := range storetest.QueryRows(t, e.db.SuperURL, "SELECT title, coalesce(owner_id::text, 'shared') FROM folders WHERE parent_id IS NOT NULL") {
		out[r[0]] = r[1]
	}
	return out
}

// itest:personal-tree: a user's first write to Personal makes its root, once, and a read makes none.
func TestPersonalTree(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, u1, u2 := itestCtx(t), e.someone(), e.someone()
			const roots = "folders WHERE owner_id IS NOT NULL AND parent_id IS NULL"
			if tr := e.treeAs(t, u1); len(tr.Folders)+len(tr.Boards) != 0 || tr.Private {
				t.Errorf("a new user's tree is %+v", tr)
			}
			_, _ = e.svc.UpdateFolder(ctx, u1, "nope", core.FolderChange{Title: ptr("x")})
			if n := e.count(t, roots); n != 0 {
				t.Errorf("reads and a refused write made %d personal roots", n)
			}
			shared := e.folderAs(t, u1, "Drafts", core.RootFolder)
			mine, theirs := e.folderAs(t, u1, "Drafts", core.PersonalFolder), e.folderAs(t, u2, "drafts", core.PersonalFolder)
			if _, err := e.svc.CreateFolder(ctx, u1, "DRAFTS", core.PersonalFolder); refusal(err) != "/title folders.title.taken" {
				t.Errorf("a second Drafts in one area: %v", err)
			}
			sub := e.folderAs(t, u1, "Below", mine)
			b1, b2, b3 := e.boardAs(t, u1, "in sub", sub), e.boardAs(t, u1, "top", core.PersonalFolder), e.boardAs(t, u2, "their", theirs)
			b4 := e.boardAs(t, u2, "shared", shared)
			want := core.BoardTree{Folders: []core.Folder{{UID: sub, Title: "Below", Parent: mine}},
				Boards: []core.TreeBoard{{UID: b1, Title: "in sub", Folder: sub}, {UID: b4, Title: "shared", Folder: shared}, {UID: b2, Title: "top", Folder: core.PersonalFolder}}}
			drafts := []core.Folder{{UID: shared, Title: "Drafts", Parent: core.RootFolder}, {UID: mine, Title: "Drafts", Parent: core.PersonalFolder}}
			slices.SortFunc(drafts, func(a, b core.Folder) int { return strings.Compare(a.UID, b.UID) })
			want.Folders = append(want.Folders, drafts...)
			if tr := e.treeAs(t, u1); !slices.Equal(tr.Folders, want.Folders) || !slices.Equal(tr.Boards, want.Boards) {
				t.Errorf("tree\n%+v\nwant\n%+v", tr, want)
			}
			if tr := e.treeAs(t, u2); len(tr.Folders) != 2 || len(tr.Boards) != 2 || !slices.Contains(tr.Boards, core.TreeBoard{UID: b3, Title: "their", Folder: theirs}) {
				t.Errorf("the other user's tree is %+v", tr)
			}
			// No answer carries a root's uid, and no request can use it.
			for _, r := range storetest.QueryRows(t, e.db.SuperURL, "SELECT uid, owner_id::text, managed_by, path FROM "+roots) {
				if r[2] != "system" || r[3] != "/"+r[0]+"/" || strings.Contains(r[0], strings.ReplaceAll(r[1], "-", "")) {
					t.Errorf("a personal root is %v", r)
				}
				if _, err := e.svc.CreateFolder(ctx, u1, "x", r[0]); refusal(err) != "/parent folders.parent.unknown" {
					t.Errorf("a folder in a root by its uid: %v", err)
				}
				if err := e.svc.MoveBoard(ctx, u1, b4, core.BoardMove{Folder: r[0], Confirm: true}); refusal(err) != "/folder boards.folder.unknown" {
					t.Errorf("a board into a root by its uid: %v", err)
				}
				if _, err := e.svc.DeleteFolder(ctx, u1, r[0], core.FolderDelete{}); refusal(err) != "notFound" {
					t.Errorf("delete a root by its uid: %v", err)
				}
			}
			for _, rc := range []*core.RequestCtx{u1, e.someone()} {
				_, err1 := e.svc.UpdateFolder(ctx, rc, core.PersonalFolder, core.FolderChange{Title: ptr("Mine")})
				_, err2 := e.svc.DeleteFolder(ctx, rc, core.PersonalFolder, core.FolderDelete{})
				if refusal(err1) != " folders.root" || refusal(err2) != " folders.root" {
					t.Errorf("a change of the area: %v, %v", err1, err2)
				}
			}
			// The limits are per area.
			at := mine
			for i := range core.FolderDepthMax - 1 {
				at = e.folderAs(t, u1, fmt.Sprint("level ", i+2), at)
			}
			if _, err := e.svc.CreateFolder(ctx, u1, "six", at); refusal(err) != "/parent folders.parent.tooDeep" {
				t.Errorf("a sixth level: %v", err)
			}
			if _, err := e.svc.DeleteFolder(ctx, u1, mine, core.FolderDelete{}); err != nil {
				t.Fatal(err)
			}
			if o := e.owners(t); o["Below"] != u1.Actor.ID.String() {
				t.Errorf("after the delete of its parent, Below is %s", o["Below"])
			}
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO folders (org_id, id, uid, title, parent_id, path)
				SELECT org_id, gen_random_uuid(), 'f-' || g, 'f ' || g, id, path || 'f-' || g || '/' FROM folders, generate_series(1, $2::int) g WHERE owner_id = $1 AND parent_id IS NULL`,
				u1.Actor.ID, core.FoldersMax-5)
			if _, err := e.svc.CreateFolder(ctx, u1, "one more", core.PersonalFolder); refusal(err) != " folders.tooMany" {
				t.Errorf("the 501st folder of an area: %v", err)
			}
			if _, err := e.svc.UpdateFolder(ctx, u1, shared, core.FolderChange{Title: ptr("Shared drafts"), Parent: ptr(core.PersonalFolder), Confirm: true}); refusal(err) != " folders.tooMany" {
				t.Errorf("a move into a full area: %v", err)
			}
			e.folderAs(t, u1, "one more", core.RootFolder)
			e.folderAs(t, u2, "one more", core.PersonalFolder)
			// Each area is cut by itself.
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag, tags_version)
				SELECT org_id, gen_random_uuid(), 'bulk-' || g, id, 'bulk ' || g, 1, 1, 1 FROM folders, generate_series(1, $1::int) g WHERE uid = 'root'`, core.TreeBoardsMax)
			if tr := e.treeAs(t, u1); !tr.Truncated || len(tr.Boards) != core.TreeBoardsMax+2 {
				t.Errorf("with a full Shared: %d boards, truncated %v", len(tr.Boards), tr.Truncated)
			}
		})
	}
}

// itest:personal-tree: two first writes at once, 50 rounds.
func TestPersonalRootRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx := itestCtx(t)
			for round := range 50 {
				rc := e.someone()
				writes := []func() error{
					func() error { _, err := e.svc.CreateBoardIn(ctx, rc, titled(t, "a"), core.PersonalFolder); return err },
					func() error { _, err := e.svc.CreateBoardIn(ctx, rc, titled(t, "b"), core.PersonalFolder); return err },
					func() error { _, err := e.svc.CreateFolder(ctx, rc, "c", core.PersonalFolder); return err },
				}
				start, errs := make(chan struct{}), make([]error, len(writes))
				var wg sync.WaitGroup
				for i, w := range writes {
					wg.Add(1)
					go func() { defer wg.Done(); <-start; errs[i] = w() }()
				}
				close(start)
				wg.Wait()
				n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM folders WHERE owner_id = $1 AND parent_id IS NULL", rc.Actor.ID)
				if errs[0] != nil || errs[1] != nil || errs[2] != nil || n != 1 {
					t.Fatalf("round %d: %v, %d roots", round, errs, n)
				}
			}
		})
	}
}

func ptr(s string) *string { return &s }

// itest:area-move: a folder of three levels to Personal and back.
func TestAreaMove(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, u1, u2 := itestCtx(t), e.someone(), e.someone()
			a := e.folderAs(t, u1, "A", core.RootFolder)
			b := e.folderAs(t, u1, "B", a)
			cc := e.folderAs(t, u1, "C", b)
			gone := e.folderAs(t, u1, "Gone", b)
			if _, err := e.svc.DeleteFolder(ctx, u1, gone, core.FolderDelete{}); err != nil {
				t.Fatal(err)
			}
			boards := []string{e.boardAs(t, u1, "in a", a), e.boardAs(t, u1, "in c", cc)}
			for _, uid := range boards {
				if err := e.svc.SetStarred(ctx, u2, uid, true); err != nil {
					t.Fatal(err)
				}
				if err := e.svc.RecordView(ctx, u2, uid, nil); err != nil {
					t.Fatal(err)
				}
			}
			state := func() string {
				return storetest.QueryString(t, e.db.SuperURL, `SELECT (SELECT string_agg((to_jsonb(b) - 'shared_version')::text, ',' ORDER BY id) FROM boards b)
					|| (SELECT string_agg(s::text, ',' ORDER BY s::text) FROM stars s) || (SELECT string_agg(r::text, ',' ORDER BY r::text) FROM recent_views r)`)
			}
			before := state()
			seen := func(rc *core.RequestCtx) string {
				s, _, err1 := e.svc.ListStarred(ctx, rc)
				r, _, err2 := e.svc.ListRecent(ctx, rc, 50)
				l := list(t, e.svc, rc, core.BoardFilter{})
				if err1 != nil || err2 != nil {
					t.Fatal(err1, err2)
				}
				tr := e.treeAs(t, rc)
				return fmt.Sprint(len(s), len(r), len(l.Items), len(tr.Folders), len(tr.Boards))
			}
			move := func(to string) {
				t.Helper()
				f, err := e.svc.UpdateFolder(ctx, u1, a, core.FolderChange{Parent: &to})
				f.ETag = ""
				if err != nil || f != (core.Folder{UID: a, Title: "A", Parent: to}) {
					t.Fatalf("move to %s = %+v, %v", to, f, err)
				}
				if after := state(); after != before {
					t.Errorf("the move to %s changed\n%s\nto\n%s", to, before, after)
				}
			}
			if got := seen(u2); got != "2 2 2 3 2" {
				t.Fatalf("before the move the other user sees %s", got)
			}
			move(core.PersonalFolder)
			id := u1.Actor.ID.String()
			if o := e.owners(t); o["A"] != id || o["B"] != id || o["C"] != id || o["Gone"] != id {
				t.Errorf("owners %v, want %s for all", o, id)
			}
			if n := e.count(t, "folders f, folders r WHERE r.owner_id IS NOT NULL AND r.parent_id IS NULL AND f.parent_id IS NOT NULL AND NOT starts_with(f.path, r.path)"); n != 0 {
				t.Errorf("%d paths don't start at the personal root", n)
			}
			if got := seen(u2); got != "0 0 0 0 0" {
				t.Errorf("after the move the other user sees %s", got)
			}
			if got := seen(u1); got != "0 0 2 3 2" {
				t.Errorf("after the move the owner sees %s", got)
			}
			l := list(t, e.svc, u1, core.BoardFilter{})
			if !l.Items[0].Personal || !l.Items[1].Personal {
				t.Errorf("the owner's list isn't marked: %+v", l.Items)
			}
			move(core.RootFolder)
			if o := e.owners(t); o["A"] != "shared" || o["B"] != "shared" || o["C"] != "shared" || o["Gone"] != "shared" {
				t.Errorf("back in Shared the owners are %v", o)
			}
			if got := seen(u2); got != "2 2 2 3 2" {
				t.Errorf("back in Shared the other user sees %s", got)
			}
			if _, err := e.svc.SaveBoard(ctx, u2, boards[1], 1, titled(t, "saved"), ""); err != nil {
				t.Errorf("a save with the ETag from before the moves: %v", err)
			}
			e.checkPaths(t)
		})
	}
}

// itest:area-history (IA-006): shared_version is the head at the last move to Shared.
func TestAreaHistory(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, u := itestCtx(t), e.someone()
			shared := func(uid string) string {
				return storetest.QueryString(t, e.db.SuperURL, "SELECT head_version || ' ' || coalesce(shared_version::text, 'null') FROM boards WHERE uid = $1", uid)
			}
			check := func(when, uid, want string) {
				t.Helper()
				if got := shared(uid); got != want {
					t.Errorf("%s: head and shared version %s, want %s", when, got, want)
				}
			}
			save := func(uid string, etag int64) error {
				_, err := e.svc.SaveBoard(ctx, u, uid, etag, titled(t, fmt.Sprint("v", etag+1)), "")
				return err
			}
			f := e.folderAs(t, u, "F", core.PersonalFolder)
			one, two := e.boardAs(t, u, "one", core.PersonalFolder), e.boardAs(t, u, "two", f)
			for _, uid := range []string{one, two} {
				if err := save(uid, 1); err != nil {
					t.Fatal(err)
				}
			}
			check("in Personal", one, "2 null")
			if err := e.svc.MoveBoard(ctx, u, one, core.BoardMove{Folder: core.RootFolder}); err != nil {
				t.Fatal(err)
			}
			check("shared", one, "2 2")
			if err := save(one, 2); err != nil {
				t.Fatal(err)
			}
			g := e.folderAs(t, u, "G", core.RootFolder)
			if err := e.svc.MoveBoard(ctx, u, one, core.BoardMove{Folder: g}); err != nil {
				t.Fatal(err)
			}
			check("moved inside Shared", one, "3 2")
			for _, to := range []string{core.PersonalFolder, core.RootFolder} {
				if err := e.svc.MoveBoard(ctx, u, one, core.BoardMove{Folder: to}); err != nil {
					t.Fatal(err)
				}
			}
			check("shared again", one, "3 3")
			// A folder's move waits for a save that holds a board of it, and takes the head it wrote.
			release := storetest.InTx(t, e.db.SuperURL, "UPDATE boards SET head_version = 9 WHERE uid = $1", two)
			moved := make(chan error, 1)
			go func() {
				_, err := e.svc.UpdateFolder(ctx, u, f, core.FolderChange{Parent: ptr(core.RootFolder)})
				moved <- err
			}()
			lockWaiters(t, e, 1)
			release()
			if err := <-moved; err != nil {
				t.Fatal(err)
			}
			check("a folder shared beside a save", two, "9 9")
			check("always shared", e.boardAs(t, u, "always", core.RootFolder), "1 null")
		})
	}
}

// itest:personal-audit (T11-017, ADR-0106): the events of Personal say what those of Shared do; a move between the areas adds the areas and the uids it is about. The chain holds.
func TestPersonalAudit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, u := itestCtx(t), e.someone()
			f := e.folderAs(t, u, "Secret one", core.PersonalFolder)
			b := e.boardAs(t, u, "Secret board", f)
			do := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			update := func(ch core.FolderChange) error { _, err := e.svc.UpdateFolder(ctx, u, f, ch); return err }
			_, err := e.svc.SaveBoard(ctx, u, b, 1, titled(t, "Secret save"), "Secret message")
			do(err)
			g := e.folderAs(t, u, "Secret two", core.PersonalFolder)
			do(update(core.FolderChange{Title: ptr("Secret three"), Parent: &g}))
			do(e.svc.MoveBoard(ctx, u, b, core.BoardMove{Folder: g}))
			do(e.svc.MoveBoard(ctx, u, b, core.BoardMove{Folder: f}))
			do(update(core.FolderChange{Title: ptr("Open"), Parent: ptr(core.RootFolder)}))
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
				SELECT org_id, gen_random_uuid(), 'filed', id, gen_random_uuid(), 'r', 'threshold', 1, 1, 0 FROM folders WHERE uid = $1`, f)
			do(update(core.FolderChange{Title: ptr("Secret four"), Parent: ptr(core.PersonalFolder), Confirm: true}))
			do(e.svc.MoveBoard(ctx, u, b, core.BoardMove{Folder: core.RootFolder}))
			do(e.svc.MoveBoard(ctx, u, b, core.BoardMove{Folder: g}))
			do(e.svc.DeleteBoard(ctx, u, b, 2))
			_, err = e.svc.DeleteFolder(ctx, u, g, core.FolderDelete{})
			do(err)
			evs, prevs, hashes := auditRows(t, e, e.org)
			var got []string
			for i, ev := range evs {
				diff := ""
				if ev.Diff != nil {
					var v any
					if err := json.Unmarshal(ev.Diff, &v); err != nil {
						t.Fatal(err)
					}
					sorted, _ := json.Marshal(v)
					diff = strings.ReplaceAll(string(sorted), " ", "")
				}
				got = append(got, ev.Action+" "+ev.ResourceID+" "+diff)
				var prev []byte
				if i > 0 {
					prev = hashes[i-1]
				}
				h, err := store.AuditHash(prev, e.org, ev)
				if err != nil || string(h[:]) != string(hashes[i]) || string(prev) != string(prevs[i]) {
					t.Errorf("event %d %s is not chained (%v)", i, ev.Action, err)
				}
			}
			type ops = []map[string]any
			said := func(list ops) string { s, _ := json.Marshal(list); return strings.ReplaceAll(string(s), " ", "") }
			was := func(path, from, to string) ops {
				return ops{{"op": "test", "path": path, "value": from}, {"op": "replace", "path": path, "value": to}}
			}
			made := func(v any) ops { return ops{{"op": "add", "path": "", "value": v}} }
			list := func(path string, uids ...string) ops { return ops{{"op": "add", "path": path, "value": uids}} }
			doc := func(title, parent string) map[string]any { return map[string]any{"title": title, "parent": parent} }
			const mine, open = core.PersonalFolder, core.RootFolder
			want := []string{
				"folder.create " + f + " " + said(made(doc("Secret one", mine))),
				"board.create " + b + " " + said(slices.Concat(made(json.RawMessage(titled(t, "Secret board"))), ops{{"op": "add", "path": "/folder", "value": f}})),
				"board.update " + b + " " + said(ops{{"op": "replace", "path": "/title", "value": "Secret save"}}),
				"folder.create " + g + " " + said(made(doc("Secret two", mine))),
				"folder.rename " + f + " " + said(was("/title", "Secret one", "Secret three")), "folder.move " + f + " " + said(was("/parent", mine, g)),
				"board.move " + b + " " + said(was("/folder", f, g)), "board.move " + b + " " + said(was("/folder", g, f)),
				"folder.rename " + f + " " + said(was("/title", "Secret three", "Open")),
				"folder.move " + f + " " + said(slices.Concat(was("/area", "personal", "shared"), list("/boards", b), was("/parent", g, open))),
				"folder.rename " + f + " " + said(was("/title", "Open", "Secret four")),
				"folder.move " + f + " " + said(slices.Concat(was("/area", "shared", "personal"), list("/boards", b), list("/rules", "filed"), was("/parent", open, mine))),
				"board.move " + b + " " + said(slices.Concat(was("/area", "personal", "shared"), was("/folder", f, open))),
				"board.move " + b + " " + said(slices.Concat(was("/area", "shared", "personal"), was("/folder", open, g))),
				"board.delete " + b + " ",
				"folder.delete " + g + " " + said(ops{{"op": "test", "path": "", "value": map[string]any{"title": "Secret two", "parent": mine, "boards": []string{}, "folders": []string{}}}, {"op": "remove", "path": ""}}),
			}
			if !slices.Equal(got, want) {
				t.Errorf("events\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
			}
		})
	}
}

// itest:board-visibility: a write that waits for a board while it goes to someone's Personal area finds
// no board, whichever way it got there.
func TestAreaTakenWhileWaiting(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, u1, u2 := itestCtx(t), e.someone(), e.someone()
			mine, shared := e.folderAs(t, u1, "Mine", core.PersonalFolder), e.folderAs(t, u1, "Shared", core.RootFolder)
			for name, write := range map[string]func(uid string) error{
				"save": func(uid string) error {
					_, err := e.svc.SaveBoard(ctx, u2, uid, 1, titled(t, "theirs"), "")
					return err
				},
				"stale": func(uid string) error {
					_, err := e.svc.SaveBoard(ctx, u2, uid, 7, titled(t, "theirs"), "")
					return err
				},
				"delete": func(uid string) error { return e.svc.DeleteBoard(ctx, u2, uid, 1) },
				"move":   func(uid string) error { return e.svc.MoveBoard(ctx, u2, uid, core.BoardMove{Folder: core.RootFolder}) },
			} {
				uid := e.boardAs(t, u1, name, shared)
				release := storetest.InTx(t, e.db.SuperURL, "UPDATE boards SET folder_id = (SELECT id FROM folders WHERE uid = $2) WHERE uid = $1", uid, mine)
				done := make(chan error, 1)
				go func() { done <- write(uid) }()
				lockWaiters(t, e, 1)
				release()
				if err := <-done; refusal(err) != "notFound" {
					t.Errorf("%s: %v, want not found", name, err)
				}
				if n := e.count(t, "board_versions v JOIN boards b ON b.id = v.board_id WHERE b.deleted_at IS NOT NULL OR b.head_version <> 1"); n != 0 {
					t.Errorf("%s wrote to the board", name)
				}
			}
		})
	}
}

// itest:area-move: a folder with more boards than one move may take, deleted ones too, is refused in both
// directions and stays where it is.
func TestAreaMoveTooLarge(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, u := itestCtx(t), e.someone()
			e.svc.moveMax = 2
			for _, x := range []struct{ from, to string }{{core.RootFolder, core.PersonalFolder}, {core.PersonalFolder, core.RootFolder}} {
				f := e.folderAs(t, u, "Large", x.from)
				in := e.folderAs(t, u, "Inside", f)
				e.boardAs(t, u, "one", f)
				if err := e.svc.DeleteBoard(ctx, u, e.boardAs(t, u, "two", in), 1); err != nil {
					t.Fatal(err)
				}
				third := e.boardAs(t, u, "three", in)
				before, err := e.svc.Tree(ctx, u)
				if err != nil {
					t.Fatal(err)
				}
				_, err = e.svc.UpdateFolder(ctx, u, f, core.FolderChange{Parent: &x.to, Confirm: true})
				if got := refusal(err); got != "/parent folders.move.tooLarge" {
					t.Errorf("three boards to %s: %q", x.to, got)
				}
				if after, err := e.svc.Tree(ctx, u); err != nil || !reflect.DeepEqual(after, before) {
					t.Errorf("a refused move to %s changed the tree: %v", x.to, err)
				}
				if err := e.svc.MoveBoard(ctx, u, third, core.BoardMove{Folder: x.from}); err != nil {
					t.Fatal(err)
				}
				if _, err := e.svc.UpdateFolder(ctx, u, f, core.FolderChange{Parent: &x.to, Confirm: true}); err != nil {
					t.Errorf("two boards to %s: %v", x.to, err)
				}
				if _, err := e.svc.DeleteFolder(ctx, u, f, core.FolderDelete{}); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}
