//go:build itest

package boards_test

import (
	"errors"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func shows(n int64) *int64 { return &n }

// itest:area-share (IA-029): once Personal is private, what a move would show to everybody is asked first, by its number
// of boards, counted under the locks of the move; an answer about another number is asked again.
func TestAreaShare(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newAreaEnv(t, c)
			personal, root := core.PersonalFolder, core.RootFolder
			f := e.folder(t, "Drafts", personal)
			sub := e.folder(t, "Kafka", f)
			top := e.folder(t, "Team", root)
			b1, b2, dead := e.board(t, "one", f), e.board(t, "two", sub), e.board(t, "dead", sub)
			empty := e.folder(t, "Empty", personal)
			if err := e.boards.DeleteBoard(linkCtx(t), e.user, dead, 1); err != nil {
				t.Fatal(err)
			}
			ctx := store.WithViewer(linkCtx(t), e.user.Actor.ID)
			s := boards.New(e.app, nil)
			private := func(on bool) {
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE install_state SET sign_in_since = CASE WHEN $1 THEN now() END", on)
			}
			rows := func() string {
				return storetest.QueryString(t, e.tdb.SuperURL, `SELECT (SELECT string_agg(f::text, ',' ORDER BY id) FROM folders f)
					|| (SELECT string_agg(b::text, ',' ORDER BY id) FROM boards b) || (SELECT count(*) FROM audit_events)`)
			}
			board := func(uid, to string, n *int64) error {
				return s.MoveBoard(ctx, e.user, uid, core.BoardMove{Folder: to, Shares: n, Confirm: n == nil})
			}
			folder := func(uid, to string, n *int64) error {
				_, err := s.UpdateFolder(ctx, e.user, uid, core.FolderChange{Title: &uid, Parent: &to, Shares: n, Confirm: n == nil})
				return err
			}
			private(true)
			before := rows()
			for _, x := range []struct {
				name string
				err  error
				want int64
			}{
				{"a board, not asked about; confirm is no answer to this", board(b1, root, nil), 1},
				{"a board into a shared folder", board(b1, top, nil), 1},
				{"a board, another number", board(b1, root, shows(2)), 1},
				{"a folder: its live boards, those below it too", folder(f, root, nil), 2},
				{"a folder, an older number", folder(f, top, shows(1)), 2},
				{"a folder with no board still shows its name", folder(empty, root, nil), 0},
			} {
				var se *core.MoveShareError
				if !errors.As(x.err, &se) || se.Boards != x.want {
					t.Errorf("%s: %v, want a question about %d", x.name, x.err, x.want)
				}
			}
			if after := rows(); after != before {
				t.Errorf("a refused move wrote:\n%s\nbefore\n%s", after, before)
			}

			// A board that is on its way into the folder is counted: the move waits for it.
			release := storetest.InTx(t, e.tdb.SuperURL, `INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag, tags_version)
				SELECT org_id, gen_random_uuid(), 'late', id, 'late', 1, 1, 1 FROM folders WHERE uid = $1 FOR SHARE`, sub)
			got := make(chan error, 1)
			go func() { got <- folder(f, root, shows(2)) }()
			select {
			case err := <-got:
				t.Errorf("the move did not wait: %v", err)
				release()
			case <-time.After(500 * time.Millisecond):
				release()
				var se *core.MoveShareError
				if err := <-got; !errors.As(err, &se) || se.Boards != 3 {
					t.Errorf("beside a board made in it: %v, want a question about 3", err)
				}
			}

			// Nobody sees more: nothing is asked.
			for _, to := range []string{sub, personal, f} {
				if err := board(b1, to, nil); err != nil {
					t.Errorf("inside Personal, to %s: %v", to, err)
				}
			}
			for _, x := range []struct {
				name string
				err  error
			}{
				{"a board, by its number", board(b1, top, shows(1))},
				{"inside Shared", board(b1, root, nil)},
				{"a folder, by its number", folder(f, root, shows(2))},
				{"a folder inside Shared", folder(f, top, nil)},
				{"an empty folder", folder(empty, root, shows(0))},
			} {
				if x.err != nil {
					t.Errorf("%s: %v", x.name, x.err)
				}
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM boards WHERE uid IN ($1, $2) AND shared_version = head_version", b1, b2); n != 2 {
				t.Errorf("%d boards have their first shared version, want 2", n)
			}
			// While everybody shares one Personal area nothing asks.
			private(false)
			for _, to := range []string{personal, root} {
				if err := board(b1, to, nil); err != nil {
					t.Errorf("before sign-in, to %s: %v", to, err)
				}
			}
		})
	}
}
