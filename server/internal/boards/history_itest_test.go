//go:build itest

package boards

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The history of a board as people read it (#990, SRF-023).

// withQuery is a board with a panel for each of the queries.
func withQuery(title string, queries ...string) []byte {
	var panels []string
	for i, q := range queries {
		panels = append(panels, fmt.Sprintf(`{"id":"p-%d","title":"Panel %d","grid":{"x":0,"y":%d,"w":6,"h":4},"query":{"lang":"promql","text":"%s"},"vis":{"kind":"line"}}`, i, i, 4*i, q))
	}
	return []byte(`{"title":"` + title + `","panels":[` + strings.Join(panels, ",") + `],"sections":[]}`)
}

func (e *env) saveAs(t *testing.T, rc *core.RequestCtx, uid string, raw []byte, note string) {
	t.Helper()
	b, err := e.svc.GetBoard(itestCtx(t), rc, uid)
	if err != nil {
		t.Fatal(err)
	}
	if r, err := e.svc.SaveBoard(itestCtx(t), rc, uid, b.ETag, raw, note); err != nil || !r.Changed {
		t.Fatalf("save: %+v, %v", r.Changed, err)
	}
}

func (e *env) historyAs(t *testing.T, rc *core.RequestCtx, uid string, before int64, limit int) core.BoardHistoryPage {
	t.Helper()
	p, err := e.svc.ListBoardVersions(itestCtx(t), rc, uid, before, limit)
	if err != nil {
		t.Fatalf("the history of %s: %v", uid, err)
	}
	return p
}

// numbers is the versions of a page, with b for a bare one.
func numbers(p core.BoardHistoryPage) string {
	var out []string
	for _, v := range p.Items {
		s := fmt.Sprint(v.Version)
		if v.Bare {
			s += "b"
		}
		out = append(out, s)
	}
	return strings.Join(out, " ")
}

// itest:versions-diff-restore, its reading half (SRF-023, ENT-022, T11-006).
func TestBoardHistory(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, ben := itestCtx(t), e.someone(), e.someone()
		b := e.importAs(t, ada, "Shop", core.RootFolder, "k").UID
		e.saveAs(t, ada, b, withQuery("Shop", "a", "b"), "first")
		e.saveAs(t, ben, b, withQuery("Shop", "a2", "b", "c"), "")
		e.saveAs(t, ada, b, withQuery("Checkout", "a2", "b", "c"), "for January")
		f := e.folderAs(t, ada, "Shop", core.RootFolder)
		if err := e.svc.MoveBoard(ctx, ben, b, core.BoardMove{Folder: f}); err != nil {
			t.Fatal(err)
		}
		p := e.historyAs(t, ben, b, 0, 50)
		if p.More || numbers(p) != "4 3 2 1" || p.Board != (core.HistoryBoard{UID: b, Title: "Checkout", Version: 4, ETag: 4}) {
			t.Fatalf("the history: %+v", p)
		}
		for i, want := range []struct{ source, note, changes, file string }{
			{"ui", "for January", `{"items":[{"did":"changed","from":"Shop","to":"Checkout","what":"title"}],"more":0}`, ""},
			{"ui", "", `{"items":[{"did":"added","id":"p-2","name":"Panel 2","what":"panel"},{"did":"changed","id":"p-0","name":"Panel 0","parts":["query"],"what":"panel"}],"more":0}`, ""},
			{"ui", "first", `{"items":[{"did":"added","id":"p-0","name":"Panel 0","what":"panel"},{"did":"added","id":"p-1","name":"Panel 1","what":"panel"}],"more":0}`, ""},
			{"import", "", "", "k.json"},
		} {
			v, who := p.Items[i], ada
			if i == 1 {
				who = ben
			}
			if v.Source != want.source || v.Message != want.note || v.ImportName != want.file || string(v.Changes) != want.changes || v.Author.ID != who.Actor.ID || v.Private || v.SchemaVersion != spec.BoardSchemaVersion || v.CreatedAt.IsZero() {
				t.Errorf("version %d: %+v\nwith %s", v.Version, v, v.Changes)
			}
		}
		if len(p.Events) != 1 || p.Events[0].Kind != store.EventMove || p.Events[0].Version != 4 || p.Events[0].Author.ID != ben.Actor.ID || p.Events[0].From == nil || len(p.Events[0].From) != 0 ||
			!slices.Equal(p.Events[0].To, []string{"Shop"}) || p.Events[0].FromArea != "shared" || p.Events[0].ToArea != "shared" {
			t.Errorf("what happened: %+v", p.Events)
		}

		// One version, the earliest as it was.
		v, err := e.svc.GetBoardVersion(ctx, ben, b, 2)
		if err != nil || v.Unreadable != "" || v.Message != "first" || v.Changes == nil {
			t.Fatalf("version 2: %+v, %v", v, err)
		}
		if want, err := spec.Canonical(json.RawMessage(withQuery("Shop", "a", "b"))); err != nil || string(want) != string(v.Spec) {
			t.Errorf("version 2 is\n%s\nwant\n%s", v.Spec, want)
		}
		for _, n := range []int64{0, -1, 5, 1 << 60} {
			if _, err := e.svc.GetBoardVersion(ctx, ben, b, n); !errors.Is(err, core.ErrNotFound) {
				t.Errorf("version %d: %v", n, err)
			}
			if _, err := e.svc.DiffBoardVersions(ctx, ben, b, 1, n); !errors.Is(err, core.ErrNotFound) {
				t.Errorf("1 with %d: %v", n, err)
			}
		}

		if v, err := e.svc.GetBoardVersion(ctx, ben, b, 1); err != nil || v.ImportName != "k.json" {
			t.Errorf("the import alone: %+v, %v", v, err)
		}

		// Any two, forwards and back: every fact, and a patch that leads from one to the other.
		d, err := e.svc.DiffBoardVersions(ctx, ben, b, 2, 4)
		if err != nil || d.From != 2 || d.To != 4 || string(d.Changes) != `{"items":[{"did":"changed","from":"Shop","to":"Checkout","what":"title"},{"did":"added","id":"p-2","name":"Panel 2","what":"panel"},{"did":"changed","id":"p-0","name":"Panel 0","parts":["query"],"what":"panel"}],"more":0}` {
			t.Errorf("2 with 4: %s, %v", d.Changes, err)
		}
		v4, err := e.svc.GetBoardVersion(ctx, ben, b, 4)
		if err != nil {
			t.Fatal(err)
		}
		if want, err := spec.Diff(v.Spec, v4.Spec); err != nil || string(want) != string(d.Patch) {
			t.Errorf("the patch is %s, want %s", d.Patch, want)
		}
		if d, err := e.svc.DiffBoardVersions(ctx, ben, b, 4, 2); err != nil || !strings.Contains(string(d.Changes), `"did":"removed"`) {
			t.Errorf("4 with 2: %s, %v", d.Changes, err)
		}
		if d, err := e.svc.DiffBoardVersions(ctx, ben, b, 3, 3); err != nil || string(d.Changes) != `{"items":[],"more":0}` || string(d.Patch) != "[]" {
			t.Errorf("3 with itself: %+v, %v", d, err)
		}

		// A deleted board, for whoever may edit boards.
		if err := e.svc.DeleteBoard(ctx, ada, b, 4); err != nil {
			t.Fatal(err)
		}
		reader := e.rc(e.org)
		reader.Actor, reader.Principal.Role = ben.Actor, core.RoleViewer
		if p := e.historyAs(t, ben, b, 0, 50); !p.Board.Deleted || len(p.Items) != 4 || len(p.Events) != 2 || p.Events[0].Kind != store.EventDelete {
			t.Errorf("of the deleted board: %+v", p)
		}
		if _, err := e.svc.GetBoardVersion(ctx, ben, b, 1); err != nil {
			t.Errorf("a version of the deleted board: %v", err)
		}
		for what, err := range map[string]error{
			"the list":  func() error { _, err := e.svc.ListBoardVersions(ctx, reader, b, 0, 50); return err }(),
			"a version": func() error { _, err := e.svc.GetBoardVersion(ctx, reader, b, 1); return err }(),
			"a diff":    func() error { _, err := e.svc.DiffBoardVersions(ctx, reader, b, 1, 2); return err }(),
		} {
			if !errors.Is(err, core.ErrNotFound) {
				t.Errorf("%s of the deleted board to a reader: %v", what, err)
			}
		}
	})
}

// Pages: every version in exactly one, with the events from its oldest version on, while others save.
func TestBoardHistoryPages(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada := itestCtx(t), e.someone()
		b := e.boardAs(t, ada, "a", core.RootFolder)
		f, g := e.folderAs(t, ada, "F", core.RootFolder), e.folderAs(t, ada, "G", core.RootFolder)
		to := []string{f, g}
		for i := range 30 {
			e.saveAs(t, ada, b, titled(t, fmt.Sprint("v", i)), "")
			if i%7 == 0 {
				if err := e.svc.MoveBoard(ctx, ada, b, core.BoardMove{Folder: to[i%2]}); err != nil {
					t.Fatal(err)
				}
			}
		}
		stop := make(chan struct{})
		var saves sync.WaitGroup
		saves.Add(1)
		go func() {
			defer saves.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				h, err := e.svc.GetBoard(ctx, ada, b)
				if err == nil {
					_, err = e.svc.SaveBoard(ctx, ada, b, h.ETag, titled(t, fmt.Sprint("w", i)), "")
				}
				if err != nil {
					t.Errorf("a save beside the pages: %v", err)
					return
				}
			}
		}()
		for _, size := range []int{1, 4, 7, 200} {
			p := e.historyAs(t, ada, b, 0, size)
			top := p.Items[0].Version
			var seen []int64
			var events []string
			for {
				if len(p.Items) != size && p.More {
					t.Errorf("a page of %d has %d", size, len(p.Items))
				}
				for _, v := range p.Items {
					seen = append(seen, v.Version)
				}
				for _, ev := range p.Events {
					events = append(events, fmt.Sprint(ev.Version))
					if ev.Version < p.Items[len(p.Items)-1].Version && p.More {
						t.Errorf("an event at version %d on the page down to %d", ev.Version, p.Items[len(p.Items)-1].Version)
					}
				}
				if !p.More {
					break
				}
				p = e.historyAs(t, ada, b, seen[len(seen)-1], size)
			}
			want := make([]int64, 0, top)
			for n := top; n > 0; n-- {
				want = append(want, n)
			}
			if !slices.Equal(seen, want) {
				t.Errorf("in pages of %d: %v", size, seen)
			}
			if got := strings.Join(events, " "); got != "30 23 16 9 2" {
				t.Errorf("the events in pages of %d: %s", size, got)
			}
		}
		close(stop)
		saves.Wait()
		if p := e.historyAs(t, ada, b, 1, 50); len(p.Items) != 0 || p.More || p.Items == nil || p.Events == nil {
			t.Errorf("before version 1: %+v", p)
		}
		// At most 200 events, the newest.
		storetest.Exec(t, e.db.SuperURL, `INSERT INTO board_events (org_id, board_id, id, kind, version, uid, author_kind, private, live, at)
			SELECT org_id, id, gen_random_uuid(), 'move', 1, uid, 'local', false, true, now() + i * interval '1 s' FROM boards, generate_series(1, 250) i WHERE uid = $1`, b)
		if p := e.historyAs(t, ada, b, 2, 50); len(p.Events) != core.BoardEventsMax || !p.Events[0].At.After(p.Events[199].At) {
			t.Errorf("%d events", len(p.Events))
		}
	})
}

// A version that can't be read keeps its row and says why; what needs it is refused and names it.
func TestBoardHistoryUnreadable(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada := itestCtx(t), e.someone()
		b := e.boardAs(t, ada, "a", core.RootFolder)
		for _, title := range []string{"b", "c", "d", "e"} {
			e.saveAs(t, ada, b, titled(t, title), "")
		}
		of := "board_id = (SELECT id FROM boards WHERE uid = $1)"
		storetest.Exec(t, e.db.SuperURL, "UPDATE board_versions SET changes = NULL WHERE "+of, b)
		storetest.Exec(t, e.db.SuperURL, "UPDATE board_versions SET schema_version = 9999 WHERE version = 2 AND "+of, b)
		storetest.Exec(t, e.db.SuperURL, `UPDATE board_versions SET spec = '{"title": "d", "odd": 1}' WHERE version = 4 AND `+of, b)
		const gone = `{"items":[{"did":"changed","name":"unreadable","what":"other"}],"more":0}`
		want := []string{gone, "", gone, "", ""} // 5 to 1
		p := e.historyAs(t, ada, b, 0, 50)
		if numbers(p) != "5 4 3 2 1" {
			t.Fatalf("the history: %s", numbers(p))
		}
		for i, v := range p.Items {
			if string(v.Changes) != want[i] {
				t.Errorf("what version %d changed: %s, want %s", v.Version, v.Changes, want[i])
			}
		}
		for n, why := range map[int64]string{1: "", 2: core.UnreadableNewer, 3: "", 4: core.UnreadableInvalid, 5: ""} {
			if v, err := e.svc.GetBoardVersion(ctx, ada, b, n); err != nil || v.Unreadable != why || (v.Spec == nil) != (why != "") {
				t.Errorf("version %d: %+v, %v", n, v, err)
			}
		}
		for _, x := range []struct {
			a, b, bad int64
			why       string
		}{{1, 2, 2, core.UnreadableNewer}, {2, 1, 2, core.UnreadableNewer}, {4, 5, 4, core.UnreadableInvalid}, {1, 3, 0, ""}} {
			_, err := e.svc.DiffBoardVersions(ctx, ada, b, x.a, x.b)
			var ue *core.VersionUnreadableError
			if x.bad == 0 && err != nil || x.bad != 0 && (!errors.As(err, &ue) || ue.Version != x.bad || ue.Why != x.why) {
				t.Errorf("%d with %d: %v", x.a, x.b, err)
			}
		}

		// A source elsewhere: a list and its facts never ask it, and a version says that it is gone or that the source is away.
		src := &elsewhere{}
		e.svc.specs = src
		if p := e.historyAs(t, ada, b, 0, 50); numbers(p) != "5 4 3 2 1" || string(p.Items[2].Changes) != gone {
			t.Errorf("with a source elsewhere: %s", numbers(p))
		}
		if v, err := e.svc.GetBoardVersion(ctx, ada, b, 1); err != nil || v.Unreadable != core.UnreadableGone {
			t.Errorf("gone: %+v, %v", v, err)
		}
		var ue *core.VersionUnreadableError
		if _, err := e.svc.DiffBoardVersions(ctx, ada, b, 1, 3); !errors.As(err, &ue) || ue.Why != core.UnreadableGone || ue.Version != 1 {
			t.Errorf("a diff with what is gone: %v", err)
		}
		src.err = core.ErrVersionsAway
		if _, err := e.svc.GetBoardVersion(ctx, ada, b, 1); !errors.Is(err, core.ErrVersionsAway) {
			t.Errorf("away: %v", err)
		}
		// It is never asked for what the caller may not see.
		if _, err := e.svc.GetBoardVersion(ctx, ada, b, 9); !errors.Is(err, core.ErrNotFound) {
			t.Errorf("a version that never was: %v", err)
		}
		if got := fmt.Sprint(src.asked); got != "[[1] [1 3] [1]]" {
			t.Errorf("the source was asked for %s", got)
		}
	})
}

// elsewhere is a source of specs that has none, or doesn't answer.
type elsewhere struct {
	err   error
	asked [][]int64
}

func (s *elsewhere) Read(_ context.Context, _ *core.RequestCtx, _ uuid.UUID, versions []int64) (map[int64]store.StoredSpec, error) {
	s.asked = append(s.asked, versions)
	return nil, s.err
}

// itest:board-history-cases: what the sequences can't tell apart, one by one (IA-029, T11-031).
func TestBoardHistoryCases(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, ben := itestCtx(t), e.someone(), e.someone()
		account := e.rc(e.org)
		account.Actor = core.Actor{Kind: core.ActorServiceAccount, ID: uuid.New()}
		ok := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		move := func(rc *core.RequestCtx, uid, to string) {
			t.Helper()
			ok(moveAs(func(n *int64) error {
				return e.svc.MoveBoard(ctx, rc, uid, core.BoardMove{Folder: to, Confirm: true, Shares: n})
			}))
		}
		folder := func(rc *core.RequestCtx, uid, to string) {
			t.Helper()
			_, err := e.svc.UpdateFolder(ctx, rc, uid, core.FolderChange{Parent: &to, Confirm: true})
			ok(err)
		}
		// (a) A team's board of 40 versions, half of them from before the marks: one person takes it, saves, and brings it back. Everybody has all 40 again.
		team := e.boardAs(t, ben, "v1", core.RootFolder)
		for i := 2; i <= 40; i++ {
			e.saveAs(t, []*core.RequestCtx{ada, ben, account}[i%3], team, titled(t, fmt.Sprint("v", i)), "")
		}
		storetest.Exec(t, e.db.SuperURL, "UPDATE board_versions SET private = NULL WHERE version <= 20 AND board_id = (SELECT id FROM boards WHERE uid = $1)", team)
		move(ada, team, core.PersonalFolder)
		e.saveAs(t, ada, team, titled(t, "private"), "to myself")
		e.saveAs(t, ada, team, titled(t, "ready"), "also to myself")
		move(ada, team, core.RootFolder)
		all := "40"
		for n := 39; n > 0; n-- {
			all += fmt.Sprint(" ", n)
		}
		for _, rc := range []*core.RequestCtx{ben, account} {
			p := e.historyAs(t, rc, team, 0, 200)
			if got := numbers(p); got != "42b "+all {
				t.Errorf("(a) %s sees %s", rc.Actor.Kind, got)
			}
			if v := p.Items[0]; v.Message != "" || v.Changes != nil || !v.Private || v.Author.ID != ada.Actor.ID {
				t.Errorf("(a) the version that came to Shared: %+v", v)
			}
			// What changed from 42 to 43 may be told: 42 was there for all to see.
		}
		if got := numbers(e.historyAs(t, ada, team, 0, 200)); got != "42 41 "+all {
			t.Errorf("(a) Ada sees %s", got)
		}
		e.saveAs(t, ben, team, titled(t, "v43"), "")
		if p := e.historyAs(t, ben, team, 0, 2); numbers(p) != "43 42b" || p.Items[0].Changes == nil || !p.More {
			t.Errorf("(a) after the next save: %+v", p)
		}
		// Taken back at once: as before.
		move(ben, team, core.PersonalFolder)
		move(ben, team, core.RootFolder)
		if got := numbers(e.historyAs(t, account, team, 0, 200)); got != "43 42b "+all {
			t.Errorf("(a) after a move and its Undo the account sees %s", got)
		}

		// (g) All from before the marks: Ada's second version came to Shared, the others saved there. A move to Personal and back takes none of them away.
		old := e.boardAs(t, ada, "v1", core.PersonalFolder)
		e.saveAs(t, ada, old, titled(t, "v2"), "")
		move(ada, old, core.RootFolder)
		e.saveAs(t, ben, old, titled(t, "v3"), "")
		e.saveAs(t, account, old, titled(t, "v4"), "")
		storetest.Exec(t, e.db.SuperURL, "UPDATE board_versions SET private = NULL WHERE board_id = (SELECT id FROM boards WHERE uid = $1)", old)
		storetest.Exec(t, e.db.SuperURL, "DELETE FROM board_events WHERE board_id = (SELECT id FROM boards WHERE uid = $1)", old)
		cy := e.someone()
		sees := func(when string, who map[*core.RequestCtx]string) {
			t.Helper()
			for rc, want := range who {
				p := e.historyAs(t, rc, old, 0, 50)
				if got := numbers(p); got != want {
					t.Errorf("(g) %s %s sees %s, want %s", when, rc.Actor.Kind, got, want)
				}
				for _, v := range p.Items {
					if v.Version == 3 && v.Changes == nil {
						t.Errorf("(g) %s: version 3 doesn't say what changed", when)
					}
				}
			}
		}
		// No event says that version 2 was live: only the server can tell Ada that it isn't hers alone.
		for _, v := range e.historyAs(t, ada, old, 0, 50).Items {
			if want := v.Version > 1; v.Others != want || v.Private == (v.Version > 2) {
				t.Errorf("(g) version %d to Ada: private %v, seen by others %v, want %v", v.Version, v.Private, v.Others, want)
			}
		}
		sees("before the move", map[*core.RequestCtx]string{ada: "4 3 2 1", ben: "4 3 2b", cy: "4 3 2b", account: "4 3 2b"})
		move(ben, old, core.PersonalFolder)
		e.saveAs(t, ben, old, titled(t, "v5"), "")
		sees("in his Personal", map[*core.RequestCtx]string{ben: "5 4 3 2b"})
		move(ben, old, core.RootFolder)
		sees("afterwards", map[*core.RequestCtx]string{ada: "5b 4 3 2 1", ben: "5 4 3 2b", cy: "5b 4 3 2b", account: "5b 4 3 2b"})

		// (h) Deleted in private, and hidden in Shared since its owner left. She comes back, takes the folder, gets the board back and shares it: what she
		// had deleted never was live in Shared, though the board's row said so while it was there.
		cleo := e.someone()
		h := e.boardAs(t, cleo, "v1", core.PersonalFolder)
		e.saveAs(t, cleo, h, titled(t, "secret"), "")
		ok(e.svc.DeleteBoard(ctx, cleo, h, 2))
		storetest.Exec(t, e.db.SuperURL, "INSERT INTO users (org_id, id, email, display_name, role, active) VALUES ($1, $2, 'cleo@example.org', 'Cleo', 'editor', false)", uuid.UUID(e.org), cleo.Actor.ID)
		var left string
		ok(e.svc.db.Tx(store.WithViewer(ctx, ada.Actor.ID), e.org, func(ctx context.Context, tx *store.OrgTx) error {
			a, err := e.svc.ShareLeaver(ctx, tx, ada.Actor, core.User{ID: cleo.Actor.ID, Name: "Cleo"})
			left = a.Folder
			return err
		}))
		if _, err := e.svc.ListBoardVersions(ctx, cy, h, 0, 50); !errors.Is(err, core.ErrNotFound) {
			t.Errorf("(h) what Cleo deleted, to Cy: %v", err)
		}
		folder(cleo, left, core.PersonalFolder)
		_, err := e.svc.ReturnBoard(ctx, cleo, h, core.BoardReturn{})
		ok(err)
		e.saveAs(t, cleo, h, titled(t, "v3"), "")
		e.saveAs(t, cleo, h, titled(t, "v4"), "")
		move(cleo, h, core.RootFolder)
		if got := numbers(e.historyAs(t, cy, h, 0, 50)); got != "4b" {
			t.Errorf("(h) Cy sees %s, want 4b", got)
		}
		if _, err := e.svc.GetBoardVersion(ctx, cy, h, 2); !errors.Is(err, core.ErrNotFound) {
			t.Errorf("(h) Cy reads what Cleo had deleted: %v", err)
		}

		// (c) Deleted in Shared, and nothing else of it since: the old event of a board that came back says nothing of its next deletion.
		b := e.boardAs(t, ada, "c", core.RootFolder)
		ok(e.svc.DeleteBoard(ctx, ada, b, 1))
		_, err = e.svc.ReturnBoard(ctx, ada, b, core.BoardReturn{})
		ok(err)
		f := e.folderAs(t, ada, "C", core.PersonalFolder)
		move(ada, b, f)
		e.saveAs(t, ada, b, titled(t, "secret"), "")
		storetest.Exec(t, e.db.SuperURL, "UPDATE boards SET deleted_at = now() WHERE uid = $1", b) // leaver_delete_area, or an older server
		storetest.Exec(t, e.db.SuperURL, "UPDATE folders SET parent_id = (SELECT id FROM folders WHERE uid = 'root'), path = '/' || uid || '/' WHERE uid = $1", f)
		storetest.Exec(t, e.db.SuperURL, "UPDATE boards SET shared_version = head_version WHERE uid = $1", b) // an older server takes it along
		if _, err := e.svc.ListBoardVersions(ctx, ben, b, 0, 50); !errors.Is(err, core.ErrNotFound) {
			t.Errorf("(c) Ben finds what was deleted without an event in Personal: %v", err)
		}
		if got := e.deletedAs(t, ben, ""); len(got) != 0 {
			t.Errorf("(c) Ben's list: %+v", got)
		}

		// (d) Shared once, and deleted before the marks: its author finds it.
		d := e.boardAs(t, ada, "d", core.PersonalFolder)
		move(ada, d, core.RootFolder)
		ok(e.svc.DeleteBoard(ctx, ben, d, 1))
		storetest.Exec(t, e.db.SuperURL, "UPDATE boards SET delete_event = NULL WHERE uid = $1", d)
		storetest.Exec(t, e.db.SuperURL, "UPDATE board_versions SET private = NULL WHERE board_id = (SELECT id FROM boards WHERE uid = $1)", d)
		storetest.Exec(t, e.db.SuperURL, "DELETE FROM board_events WHERE board_id = (SELECT id FROM boards WHERE uid = $1)", d)
		if got := numbers(e.historyAs(t, ada, d, 0, 50)); got != "1" {
			t.Errorf("(d) its author sees %s", got)
		}
		if _, err := e.svc.ListBoardVersions(ctx, ben, d, 0, 50); !errors.Is(err, core.ErrNotFound) {
			t.Errorf("(d) to somebody else: %v", err)
		}
		b0 := b // that of (c), which she deleted herself
		if a, b := e.deletedAs(t, ada, ""), e.deletedAs(t, ben, ""); len(a) != 2 || a[0].UID != d || a[1].UID != b0 || len(b) != 0 {
			t.Errorf("(d) the lists: %+v, %+v", a, b)
		}

		// (e) Ada deletes in her Personal and shares the folder; Ben takes that to his. She alone finds the board, at the top of her Personal.
		g := e.folderAs(t, ada, "E", core.PersonalFolder)
		x := e.boardAs(t, ada, "e", g)
		ok(e.svc.DeleteBoard(ctx, ada, x, 1))
		folder(ada, g, core.RootFolder)
		folder(ben, g, core.PersonalFolder)
		if got := numbers(e.historyAs(t, ada, x, 0, 50)); got != "1" {
			t.Errorf("(e) Ada sees %s", got)
		}
		if _, err := e.svc.ListBoardVersions(ctx, ben, x, 0, 50); !errors.Is(err, core.ErrNotFound) {
			t.Errorf("(e) to Ben: %v", err)
		}
		if got := e.deletedAs(t, ada, "")[0]; got.UID != x || got.Folder != core.PersonalFolder || len(got.Titles) != 0 || !got.Personal {
			t.Errorf("(e) in Ada's list: %+v", got)
		}
		if got := back(e.svc.ReturnBoard(ctx, ada, x, core.BoardReturn{})); got != "e in personal, changed true, taken false" {
			t.Errorf("(e) back: %s", got)
		}
	})
}

// (i) of itest:board-history-cases: what somebody deleted in private, and what was deleted with the area of somebody who left, never was live in Shared, though
// it lies there once that area is shared: when they are back they are told that nobody else sees it, and nobody does.
func TestBoardHistoryOfLeaver(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ctx, ada, ben := itestCtx(t), e.someone(), e.someone()
		u := core.User{ID: ben.Actor.ID, Name: "Ben"}
		ok := func(err error) {
			t.Helper()
			if err != nil {
				t.Fatal(err)
			}
		}
		as := func(rc *core.RequestCtx, f func(ctx context.Context, tx *store.OrgTx) error) {
			t.Helper()
			ok(e.svc.db.Tx(store.WithViewer(ctx, rc.Actor.ID), e.org, f))
		}
		active := func(is bool) {
			t.Helper()
			storetest.Exec(t, e.db.SuperURL, "UPDATE users SET active = $2 WHERE id = $1", u.ID, is)
		}
		storetest.Exec(t, e.db.SuperURL, "INSERT INTO users (org_id, id, email, display_name, role, active) VALUES ($1, $2, 'ben@example.org', 'Ben', 'editor', true)", uuid.UUID(e.org), u.ID)

		with := e.boardAs(t, ben, "with the area", core.PersonalFolder)
		active(false)
		as(ada, func(ctx context.Context, tx *store.OrgTx) error {
			_, err := e.svc.DeleteLeaver(ctx, tx, u)
			return err
		})
		active(true)
		f := e.folderAs(t, ben, "Shop", core.PersonalFolder)
		own := e.boardAs(t, ben, "his own", f)
		ok(e.svc.DeleteBoard(ctx, ben, own, 1))
		// Live in Shared before he took and deleted it: that version everybody has seen.
		team := e.boardAs(t, ben, "the team's", f)
		ok(moveAs(func(n *int64) error {
			return e.svc.MoveBoard(ctx, ben, team, core.BoardMove{Folder: core.RootFolder, Shares: n})
		}))
		ok(e.svc.MoveBoard(ctx, ben, team, core.BoardMove{Folder: f, Confirm: true}))
		ok(e.svc.DeleteBoard(ctx, ben, team, 1))
		active(false)
		as(ada, func(ctx context.Context, tx *store.OrgTx) error {
			_, err := e.svc.ShareLeaver(ctx, tx, ada.Actor, u)
			return err
		})
		active(true)

		for uid, others := range map[string]bool{with: false, own: false, team: true} {
			p := e.historyAs(t, ben, uid, 0, 50)
			if len(p.Items) != 1 || !p.Items[0].Private || p.Items[0].Others != others {
				t.Errorf("Ben sees of %s %+v, want version 1, private, seen by others: %v", p.Board.Title, p.Items, others)
			}
			if _, err := e.svc.ListBoardVersions(ctx, ada, uid, 0, 50); !errors.Is(err, core.ErrNotFound) {
				t.Errorf("Ada lists %s: %v", p.Board.Title, err)
			}
			if _, err := e.svc.GetBoardVersion(ctx, ada, uid, 1); !errors.Is(err, core.ErrNotFound) {
				t.Errorf("Ada opens version 1 of %s: %v", p.Board.Title, err)
			}
			if _, err := e.svc.ReturnBoard(ctx, ada, uid, core.BoardReturn{ShowPrivate: true}); !errors.Is(err, core.ErrNotFound) {
				t.Errorf("Ada brings %s back: %v", p.Board.Title, err)
			}
		}
		if got := e.deletedAs(t, ada, ""); len(got) != 0 {
			t.Errorf("Ada's list of deleted boards: %+v", got)
		}

		// Back with his word, it is there for all, and he is told so.
		if _, err := e.svc.ReturnBoard(ctx, ben, own, core.BoardReturn{}); !errors.Is(err, core.ErrVersionPrivate) {
			t.Errorf("back without a word: %v", err)
		}
		_, err := e.svc.ReturnBoard(ctx, ben, own, core.BoardReturn{ShowPrivate: true})
		ok(err)
		if p := e.historyAs(t, ben, own, 0, 50); !p.Items[0].Others {
			t.Errorf("once it is back: %+v", p.Items)
		}
		if got := numbers(e.historyAs(t, ada, own, 0, 50)); got != "1b" {
			t.Errorf("Ada sees %s once it is back, want 1b", got)
		}
	})
}

// (b) of itest:board-history-cases: what was deleted in the area of all is everybody's once people sign in.
func TestBoardHistoryOfAreaOfAll(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		local, ada := e.rc(e.org), e.someone()
		b := e.boardAs(t, local, "a", core.PersonalFolder)
		e.saveAs(t, local, b, titled(t, "b"), "note")
		if err := e.svc.DeleteBoard(itestCtx(t), local, b, 2); err != nil {
			t.Fatal(err)
		}
		if _, err := e.svc.ListBoardVersions(itestCtx(t), ada, b, 0, 50); !errors.Is(err, core.ErrNotFound) {
			t.Errorf("before: %v", err)
		}
		owner, err := store.Open(itestCtx(t), e.db.OwnerURL, 2)
		if err != nil {
			t.Fatal(err)
		}
		defer owner.Close()
		if err := owner.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
			_, _, err := New(owner, nil).ShareLocalArea(ctx, tx)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		if p := e.historyAs(t, ada, b, 0, 50); numbers(p) != "2 1" || p.Items[0].Message != "note" || p.Items[0].Changes == nil || p.Items[0].Private || len(p.Events) != 1 {
			t.Errorf("afterwards: %+v", p)
		}
		if r, err := e.svc.ReturnBoard(itestCtx(t), ada, b, core.BoardReturn{}); err != nil || !r.Changed || r.Personal {
			t.Errorf("a second person brings it back: %+v, %v", r, err)
		}
	})
}

// itest:board-history-cost (T11-030), its facts: those that are missing or by older rules are worked out as a save does it, newest first, until 4 MiB of specs are read, and
// nothing is written back.
func TestBoardHistoryFacts(t *testing.T) {
	forClusters(t, func(t *testing.T, e *env) {
		ada := e.someone()
		b := e.boardAs(t, ada, "v1", core.RootFolder)
		for i := 2; i <= 12; i++ {
			e.saveAs(t, ada, b, withQuery(fmt.Sprint("v", i), strings.Split(strings.Repeat("q ", i), " ")[:i]...), "")
		}
		of := "board_id = (SELECT id FROM boards WHERE uid = $1)"
		saved := e.historyAs(t, ada, b, 0, 50)
		storetest.Exec(t, e.db.SuperURL, "UPDATE board_versions SET changes = NULL WHERE version % 2 = 0 AND "+of, b)
		storetest.Exec(t, e.db.SuperURL, `UPDATE board_versions SET changes = '{"v": 0, "items": [{"what": "wrong", "did": "changed"}], "more": 0}' WHERE version % 2 = 1 AND version > 1 AND `+of, b)
		rows := func() string {
			return storetest.QueryString(t, e.db.SuperURL, "SELECT md5(string_agg(v::text, ',' ORDER BY version)) FROM board_versions v WHERE "+of, b)
		}
		before := rows()
		for i, v := range e.historyAs(t, ada, b, 0, 50).Items {
			if string(v.Changes) != string(saved.Items[i].Changes) {
				t.Errorf("version %d: %s, the save said %s", v.Version, v.Changes, saved.Items[i].Changes)
			}
		}
		if v, err := e.svc.GetBoardVersion(itestCtx(t), ada, b, 7); err != nil || string(v.Changes) != string(saved.Items[5].Changes) {
			t.Errorf("version 7 alone: %s, %v", v.Changes, err)
		}
		if rows() != before {
			t.Error("the list wrote something")
		}
		// With room for two or three of the specs the newest versions have facts, and the others none.
		e.svc.factsMax = 3000
		p := e.historyAs(t, ada, b, 0, 50)
		with := 0
		for i, v := range p.Items {
			if v.Changes != nil {
				if with++; i != with-1 {
					t.Errorf("version %d has facts, a newer one has none", v.Version)
				}
			}
		}
		if len(p.Items) != 12 || with < 1 || with > 6 {
			t.Errorf("%d of %d versions have facts", with, len(p.Items))
		}
	})
}
