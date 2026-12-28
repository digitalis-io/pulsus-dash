//go:build itest

package boards

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// refusal is a folder answer's error as the shared cases write it.
func refusal(err error) string {
	var fe *core.FolderError
	switch {
	case err == nil:
		return ""
	case errors.As(err, &fe):
		return fe.Pointer + " " + fe.Key
	case errors.Is(err, core.ErrFolderManaged):
		return "managed"
	case errors.Is(err, core.ErrNotFound):
		return "notFound"
	}
	return "unexpected: " + err.Error()
}

func (e *env) folder(t *testing.T, title, parent string) string {
	t.Helper()
	f, err := e.svc.CreateFolder(itestCtx(t), e.rc(e.org), title, parent)
	if err != nil {
		t.Fatalf("folder %q in %s: %v", title, parent, err)
	}
	return f.UID
}

func (e *env) boardIn(t *testing.T, title, folder string) core.Board {
	t.Helper()
	b, err := e.svc.CreateBoardIn(itestCtx(t), e.rc(e.org), titled(t, title), folder)
	if err != nil {
		t.Fatalf("board %q in %s: %v", title, folder, err)
	}
	return b
}

func (e *env) tree(t *testing.T, org core.OrgID) core.BoardTree {
	t.Helper()
	tr, err := e.svc.Tree(itestCtx(t), e.rc(org))
	if err != nil {
		t.Fatalf("tree: %v", err)
	}
	return tr
}

func (e *env) folderOf(t *testing.T, board string) string {
	t.Helper()
	for _, b := range e.tree(t, e.org).Boards {
		if b.UID == board {
			return b.Folder
		}
	}
	return "absent"
}

// rows is every folder and board row, to compare a database before and after a refused write.
func (e *env) rows(t *testing.T) string {
	t.Helper()
	return storetest.QueryString(t, e.db.SuperURL, `SELECT coalesce((SELECT string_agg(f::text, E'\n' ORDER BY f.id) FROM folders f), '') || '|' ||
		coalesce((SELECT string_agg(b::text, E'\n' ORDER BY b.id) FROM boards b), '') || '|' || (SELECT count(*) FROM audit_events)`)
}

// checkPaths compares every path with the one its parents give, and every parent with a live folder.
func (e *env) checkPaths(t *testing.T) {
	t.Helper()
	for _, r := range storetest.QueryRows(t, e.db.SuperURL, `WITH RECURSIVE w AS (
		SELECT org_id, id, CASE WHEN uid = 'root' THEN '/' ELSE '/' || uid || '/' END AS want FROM folders WHERE parent_id IS NULL
		UNION ALL SELECT f.org_id, f.id, w.want || f.uid || '/' FROM folders f JOIN w ON w.org_id = f.org_id AND w.id = f.parent_id)
		SELECT f.title, f.path, coalesce(w.want, 'unreachable') FROM folders f LEFT JOIN w ON w.org_id = f.org_id AND w.id = f.id
		WHERE w.want IS DISTINCT FROM f.path`) {
		t.Errorf("folder %s has path %s, its parents give %s", r[0], r[1], r[2])
	}
	if n := e.count(t, "folders f JOIN folders p ON p.org_id = f.org_id AND p.id = f.parent_id WHERE p.deleted_at IS NOT NULL"); n != 0 {
		t.Errorf("%d folders in a deleted one", n)
	}
}

// lockWaiters waits until n sessions of the test database wait for any lock.
func lockWaiters(t *testing.T, e *env, n int64) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") < n {
		if time.Now().After(deadline) {
			t.Fatalf("fewer than %d lock waiters after 30 s", n)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

type folderCases struct {
	Cases []struct {
		Name  string `json:"name"`
		Steps []struct {
			Do, As, Board, Error, Clash string
			Title, Parent, Folder       *string
			Result                      *struct {
				Parent          string
				Boards, Folders int64
			}
		} `json:"steps"`
		Tree struct{ Folders, Boards [][3]string } `json:"tree"`
	} `json:"cases"`
}

// The server's half of unit:stub-folder-parity: the shared cases of api/fixtures/folders.
func TestFolderCases(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "api", "fixtures", "folders", "cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fx folderCases
	if err := json.Unmarshal(raw, &fx); err != nil || len(fx.Cases) == 0 {
		t.Fatalf("%d cases: %v", len(fx.Cases), err)
	}
	for _, c := range storetest.Clusters(t) {
		e := newEnv(t, c)
		for i, tc := range fx.Cases {
			t.Run(c.Name+"/"+tc.Name, func(t *testing.T) {
				rc, ctx := e.rc(e.newOrg(t, fmt.Sprintf("case-%d", i))), itestCtx(t)
				uids, names := map[string]string{}, map[string]string{core.RootFolder: core.RootFolder, core.PersonalFolder: core.PersonalFolder}
				uid := func(n string) string {
					if u, ok := uids[n]; ok {
						return u
					}
					return n
				}
				ref := func(p *string) string {
					if p == nil {
						return core.RootFolder
					}
					return uid(*p)
				}
				for n, s := range tc.Steps {
					var made, clash string
					var err error
					before := e.rows(t)
					switch s.Do {
					case "createFolder":
						var f core.Folder
						f, err = e.svc.CreateFolder(ctx, rc, *s.Title, ref(s.Parent))
						made = f.UID
					case "createBoard":
						var b core.Board
						b, err = e.svc.CreateBoardIn(ctx, rc, titled(t, *s.Title), ref(s.Folder))
						made = b.UID
					case "updateFolder":
						ch := core.FolderChange{Title: s.Title}
						if s.Parent != nil {
							p := ref(s.Parent)
							ch.Parent = &p
						}
						var f core.Folder
						if f, err = e.svc.UpdateFolder(ctx, rc, ref(s.Folder), ch); err == nil && (f.UID != ref(s.Folder) ||
							(s.Title != nil && f.Title != *s.Title) || (s.Parent != nil && f.Parent != ref(s.Parent))) {
							t.Errorf("step %d answers %+v", n, f)
						}
					case "deleteFolder":
						var d core.FolderDeleted
						d, err = e.svc.DeleteFolder(ctx, rc, ref(s.Folder), core.FolderDelete{})
						if s.Result != nil && (d.Parent != uid(s.Result.Parent) || d.Boards != s.Result.Boards || d.Folders != s.Result.Folders) {
							t.Errorf("step %d answers %+v, want %+v", n, d, *s.Result)
						}
					case "moveBoard":
						err = e.svc.MoveBoard(ctx, rc, uid(s.Board), core.BoardMove{Folder: ref(s.Folder)})
					default:
						t.Fatalf("step %d: %q", n, s.Do)
					}
					var fe *core.FolderError
					if errors.As(err, &fe) {
						clash = fe.Title
					}
					if got := refusal(err); got != s.Error || clash != s.Clash {
						t.Fatalf("step %d %s: %q clash %q, want %q clash %q", n, s.Do, got, clash, s.Error, s.Clash)
					}
					if after := e.rows(t); s.Error != "" && after != before {
						t.Errorf("step %d was refused and wrote:\n%s\nbefore\n%s", n, after, before)
					}
					if s.As != "" {
						uids[s.As], names[made] = made, s.As
					}
				}
				tr, err := e.svc.Tree(ctx, rc)
				if err != nil {
					t.Fatal(err)
				}
				fs, bs := [][3]string{}, [][3]string{}
				for _, f := range tr.Folders {
					fs = append(fs, [3]string{names[f.UID], f.Title, names[f.Parent]})
				}
				for _, b := range tr.Boards {
					bs = append(bs, [3]string{names[b.UID], b.Title, names[b.Folder]})
				}
				if !slices.Equal(fs, tc.Tree.Folders) || !slices.Equal(bs, tc.Tree.Boards) || tr.Truncated {
					t.Errorf("tree %v %v truncated %v, want %v %v", fs, bs, tr.Truncated, tc.Tree.Folders, tc.Tree.Boards)
				}
				e.checkPaths(t)
			})
		}
	}
}

// itest:folder-tree
func TestFolderTree(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			empty := e.tree(t, e.newOrg(t, "org-new"))
			if empty.Folders == nil || empty.Boards == nil || len(empty.Folders)+len(empty.Boards) != 0 || empty.Truncated {
				t.Errorf("a new organisation gives %+v, want empty lists", empty)
			}
			a := e.folder(t, "beta", core.RootFolder)
			b := e.folder(t, "Alpha", a)
			d := e.folder(t, "Deep", b)
			gone := e.folder(t, "Gone", core.RootFolder)
			var bs []core.Board
			for i, f := range []string{d, b, a, core.RootFolder, gone} {
				bs = append(bs, e.boardIn(t, fmt.Sprintf("board %d", i), f))
			}
			del := e.boardIn(t, "deleted", a)
			if err := e.svc.DeleteBoard(itestCtx(t), e.rc(e.org), del.UID, 1); err != nil {
				t.Fatal(err)
			}
			// The product never leaves a board or folder in a deleted folder; SQL does. Neither is dropped.
			child := e.folder(t, "child", gone)
			storetest.Exec(t, e.db.SuperURL, "UPDATE folders SET deleted_at = now() WHERE uid = $1", gone)
			tr := e.tree(t, e.org)
			wantF := []core.Folder{{UID: b, Title: "Alpha", Parent: a}, {UID: a, Title: "beta", Parent: "root"}, {UID: child, Title: "child", Parent: "root"}, {UID: d, Title: "Deep", Parent: b}}
			if !slices.Equal(tr.Folders, wantF) {
				t.Errorf("folders %+v, want %+v", tr.Folders, wantF)
			}
			var wantB []core.TreeBoard
			for i, f := range []string{d, b, a, "root", "root"} {
				wantB = append(wantB, core.TreeBoard{UID: bs[i].UID, Title: fmt.Sprintf("board %d", i), Folder: f})
			}
			if !slices.Equal(tr.Boards, wantB) || tr.Truncated {
				t.Errorf("boards %+v truncated %v, want %+v", tr.Boards, tr.Truncated, wantB)
			}
			// Such a board can still be moved, to the top level too.
			if err := e.svc.MoveBoard(itestCtx(t), e.rc(e.org), bs[4].UID, core.BoardMove{Folder: "root"}); err != nil {
				t.Errorf("move out of a deleted folder: %v", err)
			}
		})
	}
}

// The cuts of the two reads: the tree keeps 2,000 boards by name and says so; the search of the board
// list looks through every board, by a part of its name or by its exact tag, whatever its age.
func TestSearchPastTheCuts(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			f := e.folder(t, "Archive", core.RootFolder)
			old, err := e.svc.CreateBoardIn(itestCtx(t), e.rc(e.org), tagged(t, "zz Oldest ledger", []string{"team:payments"}), f)
			if err != nil {
				t.Fatal(err)
			}
			fill := func(from, to int) {
				storetest.Exec(t, e.db.SuperURL, `INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag, tags_version)
					SELECT org_id, gen_random_uuid(), 'bulk-' || g, id, 'bulk ' || g, 1, 1, 1 FROM folders, generate_series($1::int, $2::int) g WHERE uid = 'root'`, from, to)
				storetest.Exec(t, e.db.SuperURL, `INSERT INTO board_versions (org_id, board_id, version, spec, schema_version, content_hash, author_kind, source, created_at)
					SELECT org_id, id, 1, '{"panels":[],"sections":[]}', 3, sha256(''), 'local', 'ui', now() + interval '1 minute' FROM boards b WHERE uid LIKE 'bulk-%'
					AND NOT EXISTS (SELECT 1 FROM board_versions v WHERE v.org_id = b.org_id AND v.board_id = b.id)`)
			}
			check := func(boards int, inTree bool) {
				t.Helper()
				tr := e.tree(t, e.org)
				_, listed := find(list(t, e.svc, e.rc(e.org), core.BoardFilter{}), old.UID)
				in := slices.Contains(tr.Boards, core.TreeBoard{UID: old.UID, Title: old.Title, Folder: f})
				if listed || in != inTree || tr.Truncated == inTree || len(tr.Boards) != min(boards, core.TreeBoardsMax) {
					t.Errorf("%d boards: listed %v, in the tree %v of %d, truncated %v", boards, listed, in, len(tr.Boards), tr.Truncated)
				}
				for _, flt := range []core.BoardFilter{{Q: "OLDEST"}, {Q: "team:payments"}, {Tag: "team:payments"}} {
					if p := list(t, e.svc, e.rc(e.org), flt); len(p.Items) != 1 || p.Items[0].UID != old.UID || p.Truncated {
						t.Errorf("%d boards, %+v: %v truncated %v, want the oldest board", boards, flt, titles(p), p.Truncated)
					}
				}
			}
			fill(1, 1000)
			check(1001, true)
			fill(1001, 1999)
			check(2000, true)
			fill(2000, 2000)
			check(2001, false)
		})
	}
}

// itest:folder-depth, the part the shared cases leave: 500 live folders, deleted ones not counted.
func TestFolderLimit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			gone := e.folder(t, "Gone", core.RootFolder)
			if _, err := e.svc.DeleteFolder(itestCtx(t), e.rc(e.org), gone, core.FolderDelete{}); err != nil {
				t.Fatal(err)
			}
			storetest.Exec(t, e.db.SuperURL, `INSERT INTO folders (org_id, id, uid, title, parent_id, path)
				SELECT org_id, gen_random_uuid(), 'f-' || g, 'f ' || g, id, '/f-' || g || '/' FROM folders, generate_series(1, $1::int) g WHERE uid = 'root'`, core.FoldersMax-1)
			e.folder(t, "the 500th", core.RootFolder)
			_, err := e.svc.CreateFolder(itestCtx(t), e.rc(e.org), "one more", core.RootFolder)
			if got := refusal(err); got != " folders.tooMany" {
				t.Errorf("the 501st folder: %q", got)
			}
		})
	}
}

// itest:folder-move-race: two people move A into B and B into A.
func TestFolderMoveRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			root := core.RootFolder
			a, b := e.folder(t, "A", root), e.folder(t, "B", root)
			for round := range 50 {
				start, errs := make(chan struct{}), make([]error, 2)
				var wg sync.WaitGroup
				for i, m := range [][2]string{{a, b}, {b, a}} {
					wg.Add(1)
					go func() {
						defer wg.Done()
						<-start
						_, errs[i] = e.svc.UpdateFolder(itestCtx(t), e.rc(e.org), m[0], core.FolderChange{Parent: &m[1]})
					}()
				}
				close(start)
				wg.Wait()
				got := []string{refusal(errs[0]), refusal(errs[1])}
				slices.Sort(got)
				if !slices.Equal(got, []string{"", "/parent folders.parent.ownSubtree"}) {
					t.Fatalf("round %d: %q", round, got)
				}
				e.checkPaths(t)
				for _, f := range []string{a, b} {
					if _, err := e.svc.UpdateFolder(itestCtx(t), e.rc(e.org), f, core.FolderChange{Parent: &root}); err != nil {
						t.Fatal(err)
					}
				}
			}
		})
	}
}

// itest:folder-delete: the boards stay, soft-deleted ones move too and are not counted.
func TestFolderDelete(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			infra := e.folder(t, "Infrastructure", core.RootFolder)
			kafka := e.folder(t, "Kafka", infra)
			prod := e.folder(t, "Production", kafka)
			deep := e.folder(t, "eu-west-1", prod)
			b1, b2, b3 := e.boardIn(t, "one", kafka), e.boardIn(t, "two", kafka), e.boardIn(t, "three", kafka)
			below := e.boardIn(t, "below", deep)
			if err := e.svc.DeleteBoard(itestCtx(t), e.rc(e.org), b3.UID, 1); err != nil {
				t.Fatal(err)
			}
			live := func() string {
				return storetest.QueryString(t, e.db.SuperURL, "SELECT string_agg(uid || head_version || etag, ',' ORDER BY uid) FROM boards WHERE deleted_at IS NULL")
			}
			before := live()
			got, err := e.svc.DeleteFolder(itestCtx(t), e.rc(e.org), kafka, core.FolderDelete{})
			if want := (core.FolderDeleted{Parent: infra, Boards: 2, Folders: 1}); err != nil || got != want {
				t.Fatalf("delete = %+v, %v; want %+v", got, err, want)
			}
			if after := live(); after != before {
				t.Errorf("live boards %s, want %s", after, before)
			}
			if f1, f2, f := e.folderOf(t, b1.UID), e.folderOf(t, b2.UID), e.folderOf(t, below.UID); f1 != infra || f2 != infra || f != deep {
				t.Errorf("boards in %s, %s and %s, want %s twice and %s", f1, f2, f, infra, deep)
			}
			if n := e.count(t, "boards b JOIN folders f ON f.id = b.folder_id WHERE f.deleted_at IS NOT NULL"); n != 0 {
				t.Errorf("%d boards left in the deleted folder", n)
			}
			e.checkPaths(t)
		})
	}
}

// itest:folder-delete-race: a board written into a folder that is being deleted, both ways round, each
// order forced by a row another session holds; then a rule import's locks beside a delete.
func TestFolderDeleteRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			hold := func(b core.Board) func() {
				return storetest.InTx(t, e.db.SuperURL, "SELECT 1 FROM boards WHERE uid = $1 FOR UPDATE", b.UID)
			}
			run := func(fn func() error) <-chan error {
				ch := make(chan error, 1)
				go func() { ch <- fn() }()
				return ch
			}
			del := func(f string) func() error {
				return func() error { _, err := e.svc.DeleteFolder(ctx, rc, f, core.FolderDelete{}); return err }
			}
			t.Run("move first", func(t *testing.T) {
				f, b := e.folder(t, "F1", core.RootFolder), e.boardIn(t, "b1", core.RootFolder)
				release := hold(b)
				move := run(func() error { return e.svc.MoveBoard(ctx, rc, b.UID, core.BoardMove{Folder: f}) })
				lockWaiters(t, e, 1)
				gone := run(del(f))
				lockWaiters(t, e, 2)
				release()
				if m, d := <-move, <-gone; m != nil || d != nil {
					t.Fatalf("move %v, delete %v", m, d)
				}
				if got := e.folderOf(t, b.UID); got != core.RootFolder {
					t.Errorf("the board is in %s, want root", got)
				}
			})
			t.Run("create first", func(t *testing.T) {
				f := e.folder(t, "F2", core.RootFolder)
				inserted, resume := make(chan struct{}), make(chan struct{})
				e.svc.SetAfterInsert(func() { close(inserted); <-resume })
				var b core.Board
				create := run(func() error { var err error; b, err = e.svc.CreateBoardIn(ctx, rc, titled(t, "b2"), f); return err })
				<-inserted
				e.svc.SetAfterInsert(nil)
				gone := run(del(f))
				lockWaiters(t, e, 1)
				close(resume)
				if m, d := <-create, <-gone; m != nil || d != nil {
					t.Fatalf("create %v, delete %v", m, d)
				}
				if got := e.folderOf(t, b.UID); got != core.RootFolder {
					t.Errorf("the board is in %s, want root", got)
				}
			})
			t.Run("delete first", func(t *testing.T) {
				f := e.folder(t, "F3", core.RootFolder)
				inside, other := e.boardIn(t, "inside", f), e.boardIn(t, "other", core.RootFolder)
				release := hold(inside)
				gone := run(del(f))
				lockWaiters(t, e, 1)
				move := run(func() error { return e.svc.MoveBoard(ctx, rc, other.UID, core.BoardMove{Folder: f}) })
				create := run(func() error { _, err := e.svc.CreateBoardIn(ctx, rc, titled(t, "late"), f); return err })
				lockWaiters(t, e, 3)
				// A board made at the top level doesn't wait for the folder write.
				e.boardIn(t, "meanwhile", core.RootFolder)
				release()
				if d, m, cr := <-gone, refusal(<-move), refusal(<-create); d != nil || m != "/folder boards.folder.unknown" || cr != m {
					t.Fatalf("delete %v, move %q, create %q", d, m, cr)
				}
				if got := e.folderOf(t, other.UID); got != core.RootFolder {
					t.Errorf("the board is in %s, want root", got)
				}
			})
			t.Run("rule import", func(t *testing.T) {
				f := e.folder(t, "F4", core.RootFolder)
				// The locks of an import: audit with its first rule, then the foreign key check of a rule in F.
				imported := run(func() error {
					if code := storetest.ExecCode(t, e.db.SuperURL, fmt.Sprintf(`DO $$ BEGIN
						PERFORM pg_advisory_xact_lock(hashtext('%[1]s'::uuid::text));
						WHILE NOT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
							WHERE l.locktype = 'advisory' AND NOT l.granted AND d.datname = current_database()) LOOP
							IF clock_timestamp() > now() + interval '10 s' THEN RAISE 'the delete never waited'; END IF;
							PERFORM pg_sleep(0.01);
						END LOOP;
						INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
							SELECT org_id, gen_random_uuid(), 'imported', id, gen_random_uuid(), 'r', 'threshold', 1, 1, 0 FROM folders WHERE uid = '%[2]s';
						END $$`, uuid.UUID(e.org), f)); code != "" {
						return errors.New("SQLSTATE " + code)
					}
					return nil
				})
				const held = "SELECT count(*) FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE l.locktype = 'advisory' AND l.granted AND d.datname = current_database()"
				for end := time.Now().Add(10 * time.Second); storetest.QueryInt(t, e.db.SuperURL, held) == 0; time.Sleep(time.Millisecond) {
					if time.Now().After(end) {
						t.Fatal("the import holds no lock after 10 s")
					}
				}
				gone := run(del(f))
				if i, d := <-imported, <-gone; i != nil || d != nil {
					t.Fatalf("import %v, delete %v", i, d)
				}
			})
			e.checkPaths(t)
		})
	}
}

// itest:folder-move-race: a PATCH of title and parent takes the subfolders before the audit lock, so a
// board made in a subfolder at the same time doesn't deadlock with it.
func TestFolderUpdateBesideCreate(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			to, f := e.folder(t, "To", core.RootFolder), e.folder(t, "From", core.RootFolder)
			below := e.folder(t, "Below", f)
			inserted, resume := make(chan struct{}), make(chan struct{})
			e.svc.SetAfterInsert(func() { close(inserted); <-resume })
			var b core.Board
			create := make(chan error, 1)
			go func() {
				var err error
				b, err = e.svc.CreateBoardIn(ctx, rc, titled(t, "b"), below)
				create <- err
			}()
			<-inserted
			e.svc.SetAfterInsert(nil)
			title, update := "Renamed", make(chan error, 1)
			go func() {
				_, err := e.svc.UpdateFolder(ctx, rc, f, core.FolderChange{Title: &title, Parent: &to})
				update <- err
			}()
			lockWaiters(t, e, 1)
			close(resume)
			if cr, up := <-create, <-update; cr != nil || up != nil {
				t.Fatalf("create %v, update %v; want both to succeed", cr, up)
			}
			if got := e.folderOf(t, b.UID); got != below {
				t.Errorf("the board is in %s, want %s", got, below)
			}
			e.checkPaths(t)
		})
	}
}

// itest:board-move: a move waits at most 5 s for the board's row, to the top level too.
func TestBoardMoveLockTimeout(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, cancel := context.WithTimeout(itestCtx(t), 15*time.Second)
			defer cancel()
			f := e.folder(t, "F", core.RootFolder)
			b := e.boardIn(t, "b", f)
			release := storetest.InTx(t, e.db.SuperURL, "SELECT 1 FROM boards WHERE uid = $1 FOR UPDATE", b.UID)
			defer release()
			for _, to := range []string{core.RootFolder, e.folder(t, "G", core.RootFolder)} {
				if err := e.svc.MoveBoard(ctx, e.rc(e.org), b.UID, core.BoardMove{Folder: to}); err == nil || !strings.Contains(err.Error(), "55P03") {
					t.Errorf("move to %s beside a held row: %v, want the lock timeout 55P03", to, err)
				}
			}
		})
	}
}

// itest:board-move: only the folder changes, so an open editor saves with the ETag it read.
func TestBoardMove(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			f, b := e.folder(t, "F", core.RootFolder), e.boardIn(t, "b", core.RootFolder)
			if err := e.svc.SetStarred(ctx, rc, b.UID, true); err != nil {
				t.Fatal(err)
			}
			if err := e.svc.RecordView(ctx, rc, b.UID, nil); err != nil {
				t.Fatal(err)
			}
			state := func() string {
				return storetest.QueryString(t, e.db.SuperURL, `SELECT (SELECT (to_jsonb(b) - 'folder_id')::text FROM boards b) || (SELECT string_agg(v::text, ',') FROM board_versions v)
					|| (SELECT string_agg(s::text, ',') FROM stars s) || (SELECT string_agg(r::text, ',') FROM recent_views r)
					|| coalesce((SELECT string_agg(l::text, ',') FROM alert_rule_links l), '')`)
			}
			before := state()
			if err := e.svc.MoveBoard(ctx, rc, b.UID, core.BoardMove{Folder: f}); err != nil {
				t.Fatal(err)
			}
			if after := state(); after != before {
				t.Errorf("a move changed\n%s\nto\n%s", before, after)
			}
			events := e.count(t, "audit_events")
			if err := e.svc.MoveBoard(ctx, rc, b.UID, core.BoardMove{Folder: f}); err != nil {
				t.Fatal(err)
			}
			if n := e.count(t, "audit_events"); n != events {
				t.Errorf("a move to the same folder wrote %d events", n-events)
			}
			if _, err := e.svc.SaveBoard(ctx, rc, b.UID, b.ETag, titled(t, "renamed"), ""); err != nil {
				t.Errorf("save with the ETag read before the move: %v", err)
			}
			if got := e.folderOf(t, b.UID); got != f {
				t.Errorf("after the save the board is in %s, want %s", got, f)
			}
		})
	}
}

// itest:folder-audit (T11-006, T11-017)
func TestFolderAudit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			a, b := e.folder(t, "A", core.RootFolder), e.folder(t, "B", core.RootFolder)
			child, board := e.folder(t, "Child", b), e.boardIn(t, "M", a)
			str := func(s string) *string { return &s }
			for _, ch := range []core.FolderChange{{Title: str("B2"), Parent: &a}, {Title: str("B2"), Parent: &a}, {Title: str("B3")}, {Parent: str("root")}} {
				if _, err := e.svc.UpdateFolder(ctx, rc, b, ch); err != nil {
					t.Fatal(err)
				}
			}
			if err := e.svc.MoveBoard(ctx, rc, board.UID, core.BoardMove{Folder: b}); err != nil {
				t.Fatal(err)
			}
			if _, err := e.svc.DeleteFolder(ctx, rc, b, core.FolderDelete{}); err != nil {
				t.Fatal(err)
			}
			evs, prevs, hashes := auditRows(t, e, e.org)
			var got []string
			for i, ev := range evs {
				if ev.Action != "board.create" {
					got = append(got, ev.Action+" "+ev.ResourceKind+" "+ev.ResourceID+" "+strings.ReplaceAll(string(ev.Diff), " ", ""))
				}
				var prev []byte
				if i > 0 {
					prev = hashes[i-1]
				}
				h, err := store.AuditHash(prev, e.org, ev)
				if err != nil || string(h[:]) != string(hashes[i]) || string(prev) != string(prevs[i]) {
					t.Errorf("event %d %s is not chained (%v)", i, ev.Action, err)
				}
			}
			set := func(path, from, to string) string {
				return fmt.Sprintf(`[{"op":"test","path":%q,"value":%q},{"op":"replace","path":%q,"value":%q}]`, path, from, path, to)
			}
			want := []string{
				"folder.create folder " + a + ` [{"op":"add","path":"","value":{"title":"A","parent":"root"}}]`,
				"folder.create folder " + b + ` [{"op":"add","path":"","value":{"title":"B","parent":"root"}}]`,
				"folder.create folder " + child + ` [{"op":"add","path":"","value":{"title":"Child","parent":"` + b + `"}}]`,
				"folder.rename folder " + b + " " + set("/title", "B", "B2"),
				"folder.move folder " + b + " " + set("/parent", "root", a),
				"folder.rename folder " + b + " " + set("/title", "B2", "B3"),
				"folder.move folder " + b + " " + set("/parent", a, "root"),
				"board.move board " + board.UID + " " + set("/folder", a, b),
				"folder.delete folder " + b + ` [{"op":"test","path":"","value":{"title":"B3","boards":["` + board.UID + `"],"parent":"root","folders":["` + child + `"]}},{"op":"remove","path":""}]`,
			}
			if !slices.Equal(got, want) {
				t.Errorf("events\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
			}
		})
	}
}

// T11-019: a folder managed from its source refuses its own changes, and the delete of its parent.
func TestManagedFolder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			p := e.folder(t, "P", core.RootFolder)
			m := e.folder(t, "M", p)
			storetest.Exec(t, e.db.SuperURL, "UPDATE folders SET managed_by = 'git:ops' WHERE uid = $1", m)
			before, title, root := e.rows(t), "N", core.RootFolder
			_, err1 := e.svc.UpdateFolder(ctx, rc, m, core.FolderChange{Title: &title})
			_, err2 := e.svc.UpdateFolder(ctx, rc, m, core.FolderChange{Parent: &root})
			_, err3 := e.svc.DeleteFolder(ctx, rc, m, core.FolderDelete{})
			_, err4 := e.svc.DeleteFolder(ctx, rc, p, core.FolderDelete{})
			for i, err := range []error{err1, err2, err3, err4} {
				if refusal(err) != "managed" {
					t.Errorf("change %d: %v, want managed", i+1, err)
				}
			}
			if after := e.rows(t); after != before {
				t.Error("a refused change wrote")
			}
		})
	}
}

// itest:folder-rls, the service's half: organisation B can't see, change or use a folder of A.
func TestFolderCrossOrg(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			a, board := e.folder(t, "A", core.RootFolder), e.boardIn(t, "a", core.RootFolder)
			orgB := e.newOrg(t, "org-b")
			ctx, rcB := itestCtx(t), e.rc(orgB)
			own, err := e.svc.CreateFolder(ctx, rcB, "A", core.RootFolder)
			if err != nil {
				t.Fatal(err)
			}
			before, title := e.rows(t), "X"
			_, err1 := e.svc.UpdateFolder(ctx, rcB, a, core.FolderChange{Title: &title})
			_, err2 := e.svc.DeleteFolder(ctx, rcB, a, core.FolderDelete{})
			_, err3 := e.svc.CreateFolder(ctx, rcB, "C", a)
			_, err4 := e.svc.UpdateFolder(ctx, rcB, own.UID, core.FolderChange{Parent: &a})
			_, err5 := e.svc.CreateBoardIn(ctx, rcB, titled(t, "b"), a)
			err6 := e.svc.MoveBoard(ctx, rcB, board.UID, core.BoardMove{Folder: own.UID})
			want := []string{"notFound", "notFound", "/parent folders.parent.unknown", "/parent folders.parent.unknown", "/folder boards.folder.unknown", "notFound"}
			for i, err := range []error{err1, err2, err3, err4, err5, err6} {
				if got := refusal(err); got != want[i] {
					t.Errorf("%d: %q, want %q", i+1, got, want[i])
				}
			}
			if after := e.rows(t); after != before {
				t.Error("a refused change wrote")
			}
			if tr := e.tree(t, orgB); len(tr.Folders) != 1 || len(tr.Boards) != 0 {
				t.Errorf("organisation B's tree is %+v", tr)
			}
		})
	}
}
