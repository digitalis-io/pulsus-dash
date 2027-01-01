//go:build itest

package boards

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// What a board's history is made of (#990, T11-029, ADR-0104): the facts and the mark "private" of each version, and the moves and
// deletions. Who sees which of it is in who_itest_test.go.

// events are the moves and deletions of a board in their order, each as "kind@version from > to by", with the areas, the titles on the way
// to a folder in Shared, "private", "deleted" for a board that already was, and S<n> for the version of a move to Personal that everybody knew.
func (e *env) events(t *testing.T, board string) []string {
	t.Helper()
	out := []string{}
	for _, r := range storetest.QueryRows(t, e.db.SuperURL, `SELECT e.kind || '@' || e.version
		|| coalesce(' ' || e.from_area, '') || coalesce('/' || array_to_string(e.from_titles, '/'), '')
		|| ' >' || coalesce(' ' || e.to_area, '') || coalesce('/' || array_to_string(e.to_titles, '/'), '')
		|| CASE WHEN e.private THEN ' private' ELSE '' END || CASE WHEN e.live THEN '' ELSE ' deleted' END || coalesce(' S' || e.shared_version, ''), e.author_kind || coalesce(e.author_id::text, ''), e.uid
		FROM board_events e JOIN boards b ON b.id = e.board_id WHERE b.uid = $1 ORDER BY e.version, e.at`, board) {
		if r[2] != board {
			t.Errorf("an event of %s has the uid %s", board, r[2])
		}
		out = append(out, r[0]+" by "+r[1])
	}
	return out
}

func who(rc *core.RequestCtx) string { return string(rc.Actor.Kind) + rc.Actor.ID.String() }

// itest:board-events: each row of T11-029. A deletion is the one that the board's row names, and nothing is written without its audit entry.
func TestBoardEvents(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, local := itestCtx(t), e.someone(), e.rc(e.org)
		const root, personal = core.RootFolder, core.PersonalFolder
		ok := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		move := func(rc *core.RequestCtx, uid, to string) {
			t.Helper()
			ok(e.svc.MoveBoard(ctx, rc, uid, core.BoardMove{Folder: to}))
		}
		folder := func(rc *core.RequestCtx, uid string, ch core.FolderChange) {
			t.Helper()
			_, err := e.svc.UpdateFolder(ctx, rc, uid, ch)
			ok(err)
		}
		want := func(when, uid string, list ...string) {
			t.Helper()
			if got := e.events(t, uid); !slices.Equal(got, list) {
				t.Errorf("%s:\n got %s\nwant %s", when, strings.Join(got, "\n     "), strings.Join(list, "\n     "))
			}
		}
		named := func(uid string) string {
			return storetest.QueryString(t, e.db.SuperURL, "SELECT coalesce((SELECT e.kind || '@' || e.version FROM board_events e WHERE e.id = b.delete_event AND e.board_id = b.id), 'none') FROM boards b WHERE uid = $1", uid)
		}
		a, l := " by "+who(ada), " by "+who(local)

		shop := e.folderAs(t, ada, "Shop", root)
		pay := e.folderAs(t, ada, "Payments", shop)
		mine := e.folderAs(t, ada, "Secret", personal)
		b := e.boardAs(t, ada, "one", root)
		want("made", b)

		// One board: in Shared with the way to each folder, between the areas with the areas, in Personal that it was private, and no name from there.
		move(ada, b, shop)
		move(ada, b, pay)
		move(ada, b, pay)
		_, err := e.svc.SaveBoard(ctx, ada, b, 1, titled(t, "two"), "")
		ok(err)
		move(ada, b, personal)
		move(ada, b, mine)
		move(ada, b, root)
		move(ada, b, personal)
		ok(e.svc.DeleteBoard(ctx, ada, b, 2))
		want("one board", b,
			"move@1 shared/ > shared/Shop"+a, "move@1 shared/Shop > shared/Shop/Payments"+a,
			"move@2 shared/Shop/Payments > personal"+a, "move@2 personal > personal private"+a, "move@2 personal > shared/"+a,
			"move@2 shared/ > personal S2"+a, "delete@2 personal > private"+a)
		if got := named(b); got != "delete@2" {
			t.Errorf("the deletion of the board is %s", got)
		}
		if got := storetest.QueryString(t, e.db.SuperURL, "SELECT count(*) || ' ' || count(*) FILTER (WHERE from_folder = (SELECT id FROM folders WHERE uid = $1)) FROM board_events WHERE from_folder IS NOT NULL", shop); got != "4 1" {
			t.Errorf("events with the folder they left, and with Shop: %s", got)
		}

		// While sign-in is off everybody works in one area, and nothing in it is private.
		b = e.boardAs(t, local, "local", personal)
		move(local, b, e.folderAs(t, local, "Drafts", personal))
		ok(e.svc.DeleteBoard(ctx, local, b, 1))
		want("the area of all", b, "move@1 personal > personal"+l, "delete@1 personal >"+l)

		// A folder with all below it. A deleted board knows that it left Shared, but not that it came there: that would say that it was live.
		one, two, dead := e.boardAs(t, ada, "in shop", shop), e.boardAs(t, ada, "in payments", pay), e.boardAs(t, ada, "dead", pay)
		ok(e.svc.DeleteBoard(ctx, ada, dead, 1))
		want("deleted in Shared", dead, "delete@1 shared/Shop/Payments >"+a)
		folder(ada, pay, core.FolderChange{Title: ptr("Money")})
		folder(ada, pay, core.FolderChange{Parent: ptr(root)})
		folder(ada, pay, core.FolderChange{Parent: ptr(shop)})
		want("a folder within its area", two)
		folder(ada, shop, core.FolderChange{Title: ptr("Secret shop"), Parent: ptr(personal)})
		want("a folder to Personal", one, "move@1 shared/Shop > personal"+a)
		want("a folder to Personal", two, "move@1 shared/Shop/Money > personal"+a)
		want("a folder to Personal", dead, "delete@1 shared/Shop/Payments >"+a, "move@1 shared/Shop/Money > personal deleted"+a)
		folder(ada, shop, core.FolderChange{Title: ptr("Open"), Parent: ptr(root)})
		want("and back", two, "move@1 shared/Shop/Money > personal"+a, "move@1 personal > shared/Open/Money"+a)
		want("and back", dead, "delete@1 shared/Shop/Payments >"+a, "move@1 shared/Shop/Money > personal deleted"+a)

		// A folder deleted: its live boards go to the one around it, in Personal too.
		_, err = e.svc.DeleteFolder(ctx, ada, pay, core.FolderDelete{})
		ok(err)
		want("its folder deleted", two, "move@1 shared/Shop/Money > personal"+a, "move@1 personal > shared/Open/Money"+a, "move@1 shared/Open/Money > shared/Open"+a)
		want("its folder deleted", dead, "delete@1 shared/Shop/Payments >"+a, "move@1 shared/Shop/Money > personal deleted"+a)
		in := e.boardAs(t, ada, "in secret", mine)
		_, err = e.svc.DeleteFolder(ctx, ada, mine, core.FolderDelete{})
		ok(err)
		want("a folder of Personal deleted", in, "move@1 personal > personal private"+a)

		// What is refused leaves nothing.
		before := e.count(t, "board_events")
		if err := e.svc.MoveBoard(ctx, ada, one, core.BoardMove{Folder: "nope"}); err == nil {
			t.Error("a board is in no folder")
		}
		if err := e.svc.DeleteBoard(ctx, ada, one, 7); err == nil {
			t.Error("a deletion with a stale ETag")
		}
		if n := e.count(t, "board_events"); n != before {
			t.Errorf("refusals wrote %d events", n-before)
		}

		// Every event has its audit entry: of the board, or of the folder it went with.
		if n := e.count(t, `board_events e WHERE NOT EXISTS (SELECT 1 FROM audit_events x WHERE x.actor_id = e.author_id
			AND (x.resource_id = e.uid AND x.action = 'board.' || e.kind OR x.action IN ('folder.move', 'folder.delete')))`); n != 0 {
			t.Errorf("%d events without an audit entry", n)
		}
	})
}

// A person's area that is shared when they have left: a move by whoever shared it. One that is deleted has no event, and neither has the area of
// all on the day sign-in is turned on.
func TestBoardEventsOfAreas(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, cleo, dora, admin, local := itestCtx(t), e.someone(), e.someone(), e.someone(), e.rc(e.org)
		f := e.folderAs(t, cleo, "Sub", core.PersonalFolder)
		one, dead := e.boardAs(t, cleo, "one", f), e.boardAs(t, cleo, "dead", f)
		theirs, all := e.boardAs(t, dora, "dora", core.PersonalFolder), e.boardAs(t, local, "all", core.PersonalFolder)
		if err := e.svc.DeleteBoard(ctx, cleo, dead, 1); err != nil {
			t.Fatal(err)
		}
		for i, rc := range []*core.RequestCtx{cleo, dora} {
			storetest.Exec(t, e.db.SuperURL, "INSERT INTO users (org_id, id, email, display_name, role, active) VALUES ($1, $2, $3, 'x', 'editor', false)", uuid.UUID(e.org), rc.Actor.ID, fmt.Sprint(i, "@example.org"))
		}
		owner, err := store.Open(ctx, e.db.OwnerURL, 2)
		if err != nil {
			t.Fatal(err)
		}
		defer owner.Close()
		for _, x := range []struct {
			db *store.Db
			do func(ctx context.Context, tx *store.OrgTx) error
		}{
			{e.svc.db, func(ctx context.Context, tx *store.OrgTx) error {
				_, err := e.svc.ShareLeaver(ctx, tx, admin.Actor, core.User{ID: cleo.Actor.ID, Name: "Cleo"})
				return err
			}},
			{e.svc.db, func(ctx context.Context, tx *store.OrgTx) error {
				_, err := e.svc.DeleteLeaver(ctx, tx, core.User{ID: dora.Actor.ID})
				return err
			}},
			{owner, func(ctx context.Context, tx *store.OrgTx) error {
				_, _, err := New(owner, nil).ShareLocalArea(ctx, tx)
				return err
			}},
		} {
			if err := x.db.Tx(ctx, e.org, x.do); err != nil {
				t.Fatal(err)
			}
		}
		for uid, want := range map[string][]string{
			one:    {"move@1 personal > shared/From Cleo/Sub by " + who(admin)},
			dead:   {"delete@1 personal > private by " + who(cleo)},
			theirs: {}, all: {},
		} {
			if got := e.events(t, uid); !slices.Equal(got, want) {
				t.Errorf("%v, want %v", got, want)
			}
		}
		if n := e.count(t, "boards WHERE uid = '"+theirs+"' AND deleted_at IS NOT NULL AND delete_event IS NULL"); n != 1 {
			t.Error("the board of an area that was deleted names a deletion")
		}
	})
}

// Of a folder that goes from a person's Personal to Shared the boards stay behind that were deleted there in private: nobody else would see
// them, and their owner would lose them (T11-031).
func TestDeletedBoardsStayBehind(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, local := itestCtx(t), e.someone(), e.rc(e.org)
		ok := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		toPersonal, toShared := core.BoardMove{Folder: core.PersonalFolder}, core.FolderChange{Parent: ptr(core.RootFolder)}
		for _, rc := range []*core.RequestCtx{ada, local} {
			f := e.folderAs(t, rc, "F "+string(rc.Actor.Kind), core.PersonalFolder)
			sub := e.folderAs(t, rc, "Sub", f)
			boards := map[string]string{}
			for _, name := range []string{"private", "before the migration", "old server, private", "was shared", "old server, was shared", "old server, left Shared with an event", "live"} {
				in := core.RootFolder
				if name == "private" || name == "before the migration" || name == "old server, private" || name == "live" {
					in = sub
				}
				uid := e.boardAs(t, rc, name, in)
				boards[name] = uid
				if in == core.RootFolder {
					if name == "was shared" {
						ok(e.svc.DeleteBoard(ctx, rc, uid, 1))
						// It gets into the folder as with a folder of Shared that is moved to Personal.
						storetest.Exec(t, e.db.SuperURL, "UPDATE boards SET folder_id = (SELECT id FROM folders WHERE uid = $2) WHERE uid = $1", uid, sub)
						continue
					}
					ok(e.svc.MoveBoard(ctx, rc, uid, toPersonal))
					ok(e.svc.MoveBoard(ctx, rc, uid, core.BoardMove{Folder: sub}))
				}
				switch name {
				case "private":
					ok(e.svc.DeleteBoard(ctx, rc, uid, 1))
				case "live":
				default:
					storetest.Exec(t, e.db.SuperURL, "UPDATE boards SET deleted_at = now(), etag = etag + 1, links_gone = true WHERE uid = $1", uid)
				}
			}
			storetest.Exec(t, e.db.SuperURL, "UPDATE board_versions SET private = NULL WHERE board_id IN (SELECT id FROM boards WHERE uid = ANY($1))",
				[]string{boards["before the migration"], boards["old server, left Shared with an event"]})
			_, err := e.svc.UpdateFolder(ctx, rc, f, toShared)
			ok(err)
			for name, uid := range boards {
				got := storetest.QueryString(t, e.db.SuperURL, `SELECT CASE WHEN f.owner_id IS NULL THEN 'goes along' WHEN f.parent_id IS NULL AND f.owner_id = $2 THEN 'top of Personal' ELSE 'lost' END
					|| coalesce(' S' || b.shared_version, '') FROM boards b JOIN folders f ON f.id = b.folder_id WHERE b.uid = $1`, uid, rc.Actor.ID)
				want := "goes along S1"
				if rc == ada && (name == "private" || name == "before the migration" || name == "old server, private") {
					want = "top of Personal"
				}
				if got != want {
					t.Errorf("%s, %s: %s, want %s", rc.Actor.Kind, name, got, want)
				}
				if evs := e.events(t, uid); name == "private" && len(evs) != 1 {
					t.Errorf("staying behind is no move: %v", evs)
				}
			}
			ok(e.svc.DeleteBoard(ctx, rc, boards["live"], 1))
		}
	})
}

// facts is what the version n of a board keeps: whether it is private, and its facts as JSON.
func (e *env) facts(t *testing.T, uid string, n int64) string {
	t.Helper()
	return storetest.QueryString(t, e.db.SuperURL, `SELECT coalesce(private::text, 'null') || ' ' || coalesce(changes::text, 'none') || coalesce(' from ' || restored_from, '')
		FROM board_versions v JOIN boards b ON b.id = v.board_id WHERE b.uid = $1 AND v.version = $2`, uid, n)
}

// itest:board-version-facts: each save keeps what changed and whether it was private, an import's too; the first version has no facts.
func TestBoardVersionFacts(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, local := itestCtx(t), e.someone(), e.rc(e.org)
		sa := e.rc(e.org)
		sa.Actor = core.Actor{Kind: core.ActorServiceAccount, ID: uuid.New()}
		const renamed = `{"v": 2, "more": 0, "items": [{"to": "b", "did": "changed", "from": "a", "what": "title"}]}`
		for _, x := range []struct {
			rc      *core.RequestCtx
			in      string
			private string
		}{{ada, core.RootFolder, "false"}, {ada, core.PersonalFolder, "true"}, {local, core.PersonalFolder, "false"}, {local, core.RootFolder, "false"}, {sa, core.RootFolder, "false"}} {
			b := e.boardAs(t, x.rc, "a", x.in)
			if _, err := e.svc.SaveBoard(ctx, x.rc, b, 1, titled(t, "b"), ""); err != nil {
				t.Fatal(err)
			}
			if got, want := e.facts(t, b, 1), x.private+" none"; got != want {
				t.Errorf("made by %s in %s: %s, want %s", x.rc.Actor.Kind, x.in, got, want)
			}
			if got, want := e.facts(t, b, 2), x.private+" "+renamed; got != want {
				t.Errorf("saved by %s in %s: %s, want %s", x.rc.Actor.Kind, x.in, got, want)
			}
		}
		b := e.importAs(t, ada, "a", core.RootFolder, "k")
		if _, err := e.svc.ReplaceImport(ctx, ada, b.UID, 1, titled(t, "b"), "", imported("k", "{}")); err != nil {
			t.Fatal(err)
		}
		if got := e.facts(t, b.UID, 2); got != "false "+renamed {
			t.Errorf("imported again: %s", got)
		}
		// A head of an older schema is no change by itself.
		b2, err := e.svc.CreateBoard(ctx, ada, fixture(t, "v1-full.json"))
		if err != nil {
			t.Fatal(err)
		}
		storetest.Exec(t, e.db.SuperURL, "UPDATE board_versions SET schema_version = 1 WHERE board_id = (SELECT id FROM boards WHERE uid = $1)", b2.UID)
		next, err := spec.DecodeBoard(b2.Spec, 1)
		if err != nil {
			t.Fatal(err)
		}
		next.Sections = nil
		raw, err := spec.Canonical(map[string]any{"title": "b", "panels": next.Panels, "sections": []any{}})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := e.svc.SaveBoard(ctx, ada, b2.UID, 1, raw, ""); err != nil {
			t.Fatal(err)
		}
		if got := e.facts(t, b2.UID, 2); strings.Contains(got, "other") || !strings.Contains(got, `"what": "title"`) {
			t.Errorf("over an older schema: %s", got)
		}
	})
}
