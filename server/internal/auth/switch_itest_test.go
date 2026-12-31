//go:build itest

package auth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/savedqueries"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// liveNode is a node of this release that is as it should be, but for what edit changes.
type liveNode struct {
	name  string
	caps  []string
	stats map[string]any
}

func setNodes(t *testing.T, tdb *storetest.TestDB, ns ...liveNode) {
	t.Helper()
	storetest.Exec(t, tdb.SuperURL, "DELETE FROM members")
	for _, n := range ns {
		b, _ := json.Marshal(n.stats)
		storetest.Exec(t, tdb.SuperURL, `INSERT INTO members (instance, name, roles, version, started_at, heartbeat, capabilities, stats)
			VALUES (gen_random_uuid(), $1, '{all}', 'x', now(), now(), $2, $3::text::jsonb)`, n.name, n.caps, string(b))
	}
}

func goodNode(name string) liveNode {
	return liveNode{name: name, caps: []string{core.CapSessionsV1, core.CapSignInV1, core.CapTrustedProxies}, stats: map[string]any{"kekPrimary": "file#a"}}
}

// local and user are requests before and after sign-in, with the viewer the middleware gives them.
func local(t *testing.T, org core.OrgID) (context.Context, *core.RequestCtx) {
	return store.WithViewer(itestCtx(t), core.LocalPrincipalID), &core.RequestCtx{Org: org, Actor: core.LocalActor(), Principal: core.LocalPrincipal}
}

func request(t *testing.T, org core.OrgID, u core.User) (context.Context, *core.RequestCtx) {
	return store.WithViewer(itestCtx(t), u.ID), &core.RequestCtx{Org: org, Actor: as(u), Principal: core.Principal{ID: u.ID.String(), Role: u.Role}}
}

func boardIn(t *testing.T, b *boards.Service, ctx context.Context, rc *core.RequestCtx, title, folder string) string {
	t.Helper()
	got, err := b.CreateBoardIn(ctx, rc, fmt.Appendf(nil, `{"title":%q,"panels":[],"sections":[]}`, title), folder)
	if err != nil {
		t.Fatalf("board %q: %v", title, err)
	}
	return got.UID
}

func folderIn(t *testing.T, b *boards.Service, ctx context.Context, rc *core.RequestCtx, title, parent string) string {
	t.Helper()
	got, err := b.CreateFolder(ctx, rc, title, parent)
	if err != nil {
		t.Fatalf("folder %q: %v", title, err)
	}
	return got.UID
}

func treeOf(t *testing.T, b *boards.Service, ctx context.Context, rc *core.RequestCtx) core.BoardTree {
	t.Helper()
	tr, err := b.Tree(ctx, rc)
	if err != nil {
		t.Fatalf("tree: %v", err)
	}
	return tr
}

func titles(tr core.BoardTree) string {
	var out []string
	for _, f := range tr.Folders {
		out = append(out, f.Title+"/")
	}
	for _, b := range tr.Boards {
		out = append(out, b.Title)
	}
	return strings.Join(out, ", ")
}

// itest:signin-local-personal (#60 §4): everybody's Personal area of before is a folder in Shared for everyone, whole; and
// itest:sign-in-off-on: off and on again.
func TestSignInLocalPersonal(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		s, owner := node(t, tdb.AppURL, Options{}), node(t, tdb.OwnerURL, Options{})
		b, ob := boards.New(s.o.DB, nil), boards.New(owner.o.DB, nil)
		setNodes(t, tdb, goodNode("a"), goodNode("b"))
		lctx, lrc := local(t, s.o.Org)
		parent, deepest := core.PersonalFolder, ""
		for i := range 5 {
			deepest = folderIn(t, b, lctx, lrc, fmt.Sprint("level ", i+1), parent)
			parent = deepest
		}
		gone := folderIn(t, b, lctx, lrc, "gone", core.PersonalFolder)
		if _, err := b.DeleteFolder(lctx, lrc, gone, core.FolderDelete{}); err != nil {
			t.Fatal(err)
		}
		deep, top := boardIn(t, b, lctx, lrc, "deep", deepest), boardIn(t, b, lctx, lrc, "top", core.PersonalFolder)
		folderIn(t, b, lctx, lrc, "personal, BEFORE sign-in", core.RootFolder)
		if tr := treeOf(t, b, lctx, lrc); tr.Private {
			t.Error("private while sign-in is off")
		}
		mustOn := func() core.AreaShared {
			t.Helper()
			a, err := owner.TurnOn(itestCtx(t), system, ob)
			if err != nil {
				t.Fatalf("on: %v", err)
			}
			return a
		}
		first := mustOn()
		if first.Title != "Personal, before sign-in 2" || first.Boards != 2 {
			t.Errorf("the folder: %+v", first)
		}
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM folders WHERE owner_id IS NOT NULL OR managed_by = 'system' AND uid <> 'root'"); n != 0 {
			t.Errorf("%d folders have an owner still", n)
		}
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM boards WHERE shared_version IS NOT NULL"); n != 0 {
			t.Errorf("%d boards hide the versions that everybody could see", n)
		}
		for _, u := range []core.User{ada, ben} {
			ctx, rc := request(t, s.o.Org, u)
			tr := treeOf(t, b, ctx, rc)
			if got := titles(tr); got != "level 1/, level 2/, level 3/, level 4/, level 5/, personal, BEFORE sign-in/, Personal, before sign-in 2/, deep, top" || !tr.Private {
				t.Errorf("%s sees %s, private %v", u.Name, got, tr.Private)
			}
			at := map[string]string{}
			for _, f := range tr.Folders {
				at[f.UID] = f.Parent
			}
			n := 0
			for f := deepest; f != core.RootFolder && n < 10; n++ {
				f = at[f]
			}
			if n != 6 {
				t.Errorf("%d levels, want 6", n)
			}
			for _, uid := range []string{deep, top} {
				if _, err := b.GetBoard(ctx, rc, uid); err != nil {
					t.Errorf("%s opens a board: %v", u.Name, err)
				}
			}
		}
		// It is a folder like any other, and people take what is theirs.
		actx, arc := request(t, s.o.Org, ada)
		if _, err := b.UpdateFolder(actx, arc, first.Folder, core.FolderChange{Title: ptr("Old")}); err != nil {
			t.Errorf("rename: %v", err)
		}
		var ask *core.MoveConfirmError
		if err := b.MoveBoard(actx, arc, deep, core.BoardMove{Folder: core.PersonalFolder}); !errors.As(err, &ask) {
			t.Errorf("taking a shared board isn't asked about: %v", err)
		}
		if err := b.MoveBoard(actx, arc, deep, core.BoardMove{Folder: core.PersonalFolder, Confirm: true}); err != nil {
			t.Errorf("claim: %v", err)
		}
		bctx, brc := request(t, s.o.Org, ben)
		if _, err := b.GetBoard(bctx, brc, deep); !errors.Is(err, core.ErrNotFound) {
			t.Errorf("Ben opens Ada's board: %v", err)
		}
		if _, err := b.DeleteFolder(bctx, brc, first.Folder, core.FolderDelete{}); err != nil {
			t.Errorf("delete: %v", err)
		}
		// The local principal gets nothing any more, whatever a node still believes.
		if _, err := b.Tree(lctx, lrc); !errors.Is(err, core.ErrSignInOn) {
			t.Errorf("the local principal's tree: %v", err)
		}
		mustSignIn(t, s, adaMail, adaPass)

		if err := owner.TurnOff(itestCtx(t), system); err != nil {
			t.Fatal(err)
		}
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM sessions"); n != 0 {
			t.Errorf("%d sessions after turning it off", n)
		}
		if err := owner.TurnOff(itestCtx(t), system); !errors.Is(err, ErrSwitched) {
			t.Errorf("off again: %v", err)
		}
		tr := treeOf(t, b, lctx, lrc)
		if tr.Private || strings.Contains(titles(tr), "deep") {
			t.Errorf("off: private %v, %s", tr.Private, titles(tr))
		}
		if _, err := b.GetBoard(lctx, lrc, deep); !errors.Is(err, core.ErrNotFound) {
			t.Errorf("off: the local user opens Ada's board: %v", err)
		}
		boardIn(t, b, lctx, lrc, "meanwhile", core.PersonalFolder)
		folderIn(t, b, lctx, lrc, "Personal, before sign-in 2", core.RootFolder)
		if second := mustOn(); second.Title != "Personal, before sign-in 3" || second.Boards != 1 {
			t.Errorf("the second folder: %+v", second)
		}
		if _, err := owner.TurnOn(itestCtx(t), system, ob); !errors.Is(err, ErrSwitched) {
			t.Errorf("on again: %v", err)
		}
		if got := treeOf(t, b, actx, arc); !strings.Contains(titles(got), "deep") || !got.Private {
			t.Errorf("Ada's area after off and on: %s", titles(got))
		}
		if _, err := b.GetBoard(bctx, brc, deep); !errors.Is(err, core.ErrNotFound) {
			t.Errorf("Ben, after off and on: %v", err)
		}
		if got := storetest.QueryString(t, tdb.SuperURL, "SELECT string_agg(action || ' ' || coalesce(diff->>'boards', '-'), ', ' ORDER BY at) FROM audit_events WHERE action LIKE 'sign_in.%'"); got != "sign_in.on 2, sign_in.off -, sign_in.on 1" {
			t.Errorf("audit: %s", got)
		}
	})
}

// A write of the local user that meets the switch: in no round is an area left that nobody can open, or a board lost.
func TestSignInOnRace(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		s, owner := node(t, tdb.AppURL, Options{}), node(t, tdb.OwnerURL, Options{})
		b, ob := boards.New(s.o.DB, nil), boards.New(owner.o.DB, nil)
		setNodes(t, tdb, goodNode("a"))
		made := 0
		for round := range 50 {
			setSwitch(t, tdb, false)
			var wg sync.WaitGroup
			var on error
			errs := make([]error, 4)
			start := make(chan struct{})
			for i := range errs {
				wg.Go(func() {
					ctx, rc := local(t, s.o.Org)
					<-start
					if i%2 == 0 {
						_, errs[i] = b.CreateBoardIn(ctx, rc, fmt.Appendf(nil, `{"title":"b%d-%d","panels":[],"sections":[]}`, round, i), core.PersonalFolder)
					} else {
						_, errs[i] = b.CreateFolder(ctx, rc, fmt.Sprintf("f%d-%d", round, i), core.PersonalFolder)
					}
				})
			}
			wg.Go(func() {
				<-start
				time.Sleep(time.Duration(round%10) * time.Millisecond)
				_, on = owner.TurnOn(itestCtx(t), system, ob)
			})
			close(start)
			wg.Wait()
			if on != nil {
				t.Fatalf("round %d: on: %v", round, on)
			}
			for i, err := range errs {
				switch {
				case err == nil && i%2 == 0:
					made++
				case err != nil && !errors.Is(err, core.ErrSignInOn):
					t.Fatalf("round %d: %v", round, err)
				}
			}
			if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM folders WHERE owner_id = $1", core.LocalPrincipalID); n != 0 {
				t.Fatalf("round %d: %d folders of the local principal are left", round, n)
			}
		}
		ctx, rc := request(t, s.o.Org, ada)
		if got := len(treeOf(t, b, ctx, rc).Boards); got != made || made == 0 {
			t.Errorf("%d boards are seen of %d made", got, made)
		}
	})
}

func savedAs(q *savedqueries.Service, ctx context.Context, rc *core.RequestCtx, uid string, area core.SavedQueryArea) (core.SavedQuery, error) {
	return q.Create(ctx, rc, core.SavedQueryNew{UID: uid, Title: uid, Area: area, Spec: []byte(`{"lang":"promql","queries":[{"ref":"A","text":"up"}]}`)})
}

// itest:saved-queries-switch (T11-028): what everybody had saved as Personal is Shared once sign-in is on, under the same uids and
// with who made it, and what people save then is their own through off and on again.
func TestSignInSavedQueries(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		s, owner := node(t, tdb.AppURL, Options{}), node(t, tdb.OwnerURL, Options{})
		q, ob := savedqueries.New(s.o.DB, nil), boards.New(owner.o.DB, nil)
		setNodes(t, tdb, goodNode("a"))
		lctx, lrc := local(t, s.o.Org)
		var made []core.SavedQuery
		for _, uid := range []string{"one", "two", "three"} {
			x, err := savedAs(q, lctx, lrc, uid, core.SavedQueryPersonal)
			if err != nil {
				t.Fatal(err)
			}
			made = append(made, x)
		}
		if _, err := savedAs(q, lctx, lrc, "shared", core.SavedQueryShared); err != nil {
			t.Fatal(err)
		}
		if p, err := owner.SwitchPlan(itestCtx(t)); err != nil || p.LocalQueries != 3 {
			t.Errorf("the plan counts %d, %v", p.LocalQueries, err)
		}
		// There is no board in Personal: the queries go without a folder.
		a, err := owner.TurnOn(itestCtx(t), system, ob)
		if err != nil || a.Queries != 3 || a.Folder != "" {
			t.Fatalf("on: %+v, %v", a, err)
		}
		list := func(ctx context.Context, rc *core.RequestCtx) string {
			t.Helper()
			l, err := q.List(ctx, rc, "")
			if err != nil {
				t.Fatal(err)
			}
			var out []string
			for _, x := range l.Items {
				out = append(out, x.UID+" "+string(x.Area))
			}
			slices.Sort(out)
			return strings.Join(out, ", ")
		}
		const all = "one shared, shared shared, three shared, two shared"
		actx, arc := request(t, s.o.Org, ada)
		bctx, brc := request(t, s.o.Org, ben)
		if x, y := list(actx, arc), list(bctx, brc); x != all || y != all {
			t.Errorf("Ada sees %s; Ben sees %s", x, y)
		}
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM saved_queries WHERE created_by_kind = 'local' AND created_by = $1 AND owner_id IS NULL", core.LocalPrincipalID); n != 4 {
			t.Errorf("%d know who made them", n)
		}
		if got := storetest.QueryString(t, tdb.SuperURL, "SELECT diff->>'saved_queries' FROM audit_events WHERE action = 'sign_in.on'"); got != "3" {
			t.Errorf("audit: %s", got)
		}
		// Who read one before the switch is told that it isn't as it was.
		title := "x"
		var stale *core.SavedQueryConflictError
		if _, _, err := q.Update(actx, arc, "one", made[0].ETag, core.SavedQueryChange{Title: &title}); !errors.As(err, &stale) || stale.Current.Area != core.SavedQueryShared {
			t.Errorf("an ETag from before: %v", err)
		}
		for what, f := range map[string]func() error{
			"list":   func() error { _, err := q.List(lctx, lrc, ""); return err },
			"get":    func() error { _, err := q.Get(lctx, lrc, "one"); return err },
			"create": func() error { _, err := savedAs(q, lctx, lrc, "late", core.SavedQueryPersonal); return err },
			"delete": func() error { return q.Delete(lctx, lrc, "one", made[0].ETag+1) },
		} {
			if err := f(); !errors.Is(err, core.ErrSignInOn) {
				t.Errorf("the local principal, %s: %v", what, err)
			}
		}
		if _, err := savedAs(q, actx, arc, "ada", core.SavedQueryPersonal); err != nil {
			t.Fatal(err)
		}
		if err := owner.TurnOff(itestCtx(t), system); err != nil {
			t.Fatal(err)
		}
		if got := list(lctx, lrc); got != all {
			t.Errorf("off: the local user sees %s", got)
		}
		if _, err := savedAs(q, lctx, lrc, "meanwhile", core.SavedQueryPersonal); err != nil {
			t.Fatal(err)
		}
		if a, err := owner.TurnOn(itestCtx(t), system, ob); err != nil || a.Queries != 1 {
			t.Fatalf("on again: %+v, %v", a, err)
		}
		if got := list(bctx, brc); got != "meanwhile shared, "+all {
			t.Errorf("on again: Ben sees %s", got)
		}
		if got := list(actx, arc); got != "ada personal, meanwhile shared, "+all {
			t.Errorf("on again: Ada sees %s", got)
		}
		// Somebody who is disabled keeps theirs, and neither way of dealing with their boards shows or removes them.
		storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = false WHERE id = $1", ada.ID)
		at := viewOf(t, s, ben, ada.ID)
		if _, _, err := s.ShareBoards(itestCtx(t), as(ben), boards.New(s.o.DB, nil), ada.ID, at.Etag, ""); !errors.Is(err, core.ErrNoPersonalBoards) {
			t.Errorf("sharing a leaver's boards: %v", err)
		}
		if got := list(bctx, brc); got != "meanwhile shared, "+all {
			t.Errorf("Ben sees a leaver's queries: %s", got)
		}
		storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = true WHERE id = $1", ada.ID)
		if got := list(actx, arc); got != "ada personal, meanwhile shared, "+all {
			t.Errorf("Ada, back again, sees %s", got)
		}
	})
}

// A save of the local user that meets the switch, and a query that goes to its area at that moment: each is Shared in the end or refused, and
// none is left in an area that nobody can open.
func TestSignInSavedQueriesRace(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		s, owner := node(t, tdb.AppURL, Options{}), node(t, tdb.OwnerURL, Options{})
		q, ob := savedqueries.New(s.o.DB, nil), boards.New(owner.o.DB, nil)
		setNodes(t, tdb, goodNode("a"))
		made, refused := 0, 0
		for round := range 100 {
			setSwitch(t, tdb, false)
			lctx, lrc := local(t, s.o.Org)
			moved, err := savedAs(q, lctx, lrc, fmt.Sprintf("moved-%d", round), core.SavedQueryShared)
			if err != nil {
				t.Fatal(err)
			}
			made++
			var wg sync.WaitGroup
			var on error
			errs := make([]error, 5)
			start := make(chan struct{})
			for i := range errs {
				wg.Go(func() {
					ctx, rc := local(t, s.o.Org)
					<-start
					time.Sleep(time.Duration(i) * time.Millisecond)
					if i == 0 {
						area := core.SavedQueryPersonal
						_, _, errs[i] = q.Update(ctx, rc, moved.UID, moved.ETag, core.SavedQueryChange{Area: &area})
						return
					}
					_, errs[i] = savedAs(q, ctx, rc, fmt.Sprintf("new-%d-%d", round, i), core.SavedQueryPersonal)
				})
			}
			wg.Go(func() {
				<-start
				time.Sleep(time.Duration(round%10) * time.Millisecond)
				_, on = owner.TurnOn(itestCtx(t), system, ob)
			})
			close(start)
			wg.Wait()
			if on != nil {
				t.Fatalf("round %d: on: %v", round, on)
			}
			for i, err := range errs {
				switch {
				case errors.Is(err, core.ErrSignInOn):
					refused++
				case err != nil:
					t.Fatalf("round %d, %d: %v", round, i, err)
				case i > 0:
					made++
				}
			}
			if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM saved_queries WHERE owner_id IS NOT NULL"); n != 0 {
				t.Fatalf("round %d: %d queries are left in an area that nobody can open", round, n)
			}
			// 500 at most in Shared, and this is about the switch.
			ctx, rc := request(t, s.o.Org, ada)
			l, err := q.List(ctx, rc, "")
			if err != nil || len(l.Items) != made {
				t.Fatalf("round %d: %d are seen of %d made, %v", round, len(l.Items), made, err)
			}
			storetest.Exec(t, tdb.SuperURL, "DELETE FROM saved_queries")
			made = 0
		}
		if refused == 0 || refused == 500 {
			t.Errorf("%d of 500 were refused: nothing met", refused)
		}
	})
}

// itest:sign-in-on-refuses: whoever could be kept out is the reason, and nothing has changed.
func TestSignInOnRefuses(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		owner := node(t, tdb.OwnerURL, Options{})
		s := node(t, tdb.AppURL, Options{})
		b, ob := boards.New(s.o.DB, nil), boards.New(owner.o.DB, nil)
		lctx, lrc := local(t, s.o.Org)
		boardIn(t, b, lctx, lrc, "mine", core.PersonalFolder)
		state := func() string {
			return storetest.QueryString(t, tdb.SuperURL, `SELECT (SELECT string_agg(f::text, ',' ORDER BY id) FROM folders f) || (SELECT count(*) FROM audit_events) || coalesce((SELECT sign_in_since::text FROM install_state), 'off')`)
		}
		refused := func(what, want string) {
			t.Helper()
			before := state()
			_, err := owner.TurnOn(itestCtx(t), system, ob)
			var r *RefusedError
			if !errors.As(err, &r) || !strings.Contains(err.Error(), want) {
				t.Errorf("%s: %v, want %q", what, err, want)
			}
			if after := state(); after != before {
				t.Errorf("%s: something was written", what)
			}
		}
		with := func(edit func(*liveNode)) liveNode {
			n := goodNode("n2")
			edit(&n)
			return n
		}
		setNodes(t, tdb)
		refused("no node", "no server is running")
		setNodes(t, tdb, goodNode("n1"), with(func(n *liveNode) { n.caps = []string{core.CapSessionsV1, core.CapTrustedProxies}; n.stats = nil }))
		refused("an older release", "these nodes run an older release: n2.")
		setNodes(t, tdb, goodNode("n1"), with(func(n *liveNode) { n.caps = n.caps[:2] }))
		refused("no trusted_proxies", "server.trusted_proxies is not set on n2.")
		setNodes(t, tdb, goodNode("n1"), with(func(n *liveNode) { n.stats = nil }))
		refused("no KEK", "no key-encryption key (KEK) on n2,")
		setNodes(t, tdb, goodNode("n1"), with(func(n *liveNode) { n.stats = map[string]any{"kekPrimary": "file#b"} }))
		refused("two KEKs", "(KEK): n1, n2 lack another node's")
		setNodes(t, tdb, goodNode("n1"), with(func(n *liveNode) { n.stats = map[string]any{"kekPrimary": "file#b", "kekExtra": []string{"file#a"}} }))
		refused("one knows both", "(KEK): n1 lack another node's")
		setNodes(t, tdb, goodNode("n1"), with(func(n *liveNode) { n.stats["publicURL"] = "http" }))
		refused("people come over plain http", "server.public_url is http:// on n2")
		setNodes(t, tdb, goodNode("n1"))
		until := time.Now().Add(time.Hour)
		for _, u := range []core.User{ada, ben} {
			storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET temporary_until = $2 WHERE user_id = $1", u.ID, until)
		}
		refused("only temporary passwords", "no active administrator has a password of their own")
		storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET temporary_until = NULL")
		storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = false WHERE id = $1", ada.ID)
		storetest.Exec(t, tdb.SuperURL, "UPDATE users SET role = 'editor' WHERE id = $1", ben.ID)
		refused("nobody able", "no active administrator has a password of their own")
		storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = true, role = 'admin'")

		// The marks are told, not refused: anybody can cause them.
		at := time.Now().UnixMilli()
		setNodes(t, tdb, goodNode("n1"), with(func(n *liveNode) {
			n.stats = map[string]any{"kekPrimary": "file#b", "kekExtra": []string{"file#a"}, "hostMismatchAtMs": at, "forwardedMissingAtMs": at, "forwardedUnlistedAtMs": at - 25*3600_000}
		}), liveNode{name: "n3", caps: goodNode("").caps, stats: map[string]any{"kekPrimary": "file#a", "kekExtra": []string{"file#b"}, "hostMismatchAtMs": "nonsense"}})
		p, err := owner.SwitchPlan(itestCtx(t))
		if err != nil || p.Admins != 2 || p.People != 2 || p.LocalBoards != 1 || len(p.Warnings) != 2 || !strings.Contains(p.Warnings[0], ": n2;") || !strings.Contains(p.Warnings[1], ": n2;") ||
			len(p.Faults) != 1 || !strings.Contains(p.Faults[0], "(KEK): n1 lack") {
			t.Errorf("the plan: %+v, %v", p, err)
		}
		if p.HTTPS {
			t.Error("HTTPS is taken for granted without a public URL")
		}
		storetest.Exec(t, tdb.SuperURL, "UPDATE goose_db_version SET is_applied = false WHERE version_id >= 50")
		if _, err := owner.SwitchPlan(itestCtx(t)); err == nil || !strings.Contains(err.Error(), "run \"pulsus-dash migrate\"") {
			t.Errorf("an older schema: %v", err)
		}
		storetest.Exec(t, tdb.SuperURL, "UPDATE goose_db_version SET is_applied = true WHERE version_id >= 50")
		// The application can't turn it by itself.
		if _, err := s.TurnOn(itestCtx(t), system, b); err == nil {
			t.Error("the application's role turned sign-in on")
		}
		setNodes(t, tdb, goodNode("n1"))
		if _, err := owner.TurnOn(itestCtx(t), system, ob); err != nil {
			t.Errorf("nothing in the way: %v", err)
		}
		if err := s.TurnOff(itestCtx(t), system); err == nil {
			t.Error("the application's role turned sign-in off")
		}
	})
}

// itest:leaver-boards: an administrator sees how many boards somebody has, and moves or deletes those of a disabled user only.
func TestLeaverBoards(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		s := node(t, tdb.AppURL, Options{On: true})
		b := boards.New(s.o.DB, nil)
		setSwitch(t, tdb, true)
		cleo := addUser(t, s, "cleo@example.org", strings.Repeat("Cleo Marsh ", 9)[:98], core.RoleEditor, adaPass)
		actx, arc := request(t, s.o.Org, ada)
		cctx, crc := request(t, s.o.Org, cleo)
		sub := folderIn(t, b, cctx, crc, "Sub", core.PersonalFolder)
		one, two := boardIn(t, b, cctx, crc, "one", sub), boardIn(t, b, cctx, crc, "two", core.PersonalFolder)
		dead := boardIn(t, b, cctx, crc, "dead", core.PersonalFolder)
		if err := b.DeleteBoard(cctx, crc, dead, 1); err != nil {
			t.Fatal(err)
		}
		mine := boardIn(t, b, actx, arc, "ada's", core.PersonalFolder)
		at := viewOf(t, s, ada, cleo.ID)
		if at.Boards != 2 || viewOf(t, s, ada, ben.ID).Boards != 0 {
			t.Errorf("the counts: %d", at.Boards)
		}
		state := func() string {
			return storetest.QueryString(t, tdb.SuperURL, `SELECT (SELECT string_agg(f::text, ',' ORDER BY id) FROM folders f) || (SELECT string_agg(b::text, ',' ORDER BY id) FROM boards b) || (SELECT count(*) FROM audit_events)`)
		}
		before := state()
		refuse := func(what string, by core.User, id uuid.UUID, etag int64, want error) {
			t.Helper()
			_, _, err := s.ShareBoards(itestCtx(t), as(by), b, id, etag, "")
			_, _, err2 := s.DeleteBoards(itestCtx(t), as(by), b, id, etag, "")
			var changed *core.UserChangedError
			if want == nil {
				if !errors.As(err, &changed) || !errors.As(err2, &changed) {
					t.Errorf("%s: %v, %v", what, err, err2)
				}
				return
			}
			if !errors.Is(err, want) || !errors.Is(err2, want) {
				t.Errorf("%s: %v, %v, want %v", what, err, err2, want)
			}
		}
		refuse("an active user", ada, cleo.ID, at.Etag, core.ErrUserActive)
		refuse("nobody", ada, uuid.New(), 1, core.ErrUserNotFound)
		refuse("the local principal", ada, core.LocalPrincipalID, 1, core.ErrUserNotFound)
		refuse("by an editor", cleo, cleo.ID, at.Etag, core.ErrNotAdmin)
		// The database refuses an active user too, whatever the caller checked.
		if err := s.o.DB.Tx(actx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
			if _, ok, err := tx.ShareLeaverArea(ctx, cleo.ID, "x"); ok || err != nil {
				return fmt.Errorf("share: %v, %w", ok, err)
			}
			if _, ok, err := tx.DeleteLeaverArea(ctx, cleo.ID); ok || err != nil {
				return fmt.Errorf("delete: %v, %w", ok, err)
			}
			if _, _, err := tx.ShareLocalArea(ctx, "x"); err == nil {
				return errors.New("the application may share any area")
			}
			return nil
		}); err == nil || store.SQLState(err) != "42501" && !strings.Contains(err.Error(), "commit") {
			t.Errorf("the database: %v", err)
		}
		if after := state(); after != before {
			t.Error("a refusal wrote something")
		}
		off, err := s.EditUser(itestCtx(t), as(ada), own(ada, adaPass), cleo.ID, at.Etag, UserEdit{Active: ptr(false)}, "")
		if err != nil || off.Boards != 2 {
			t.Fatalf("disable: %+v, %v", off, err)
		}
		refuse("as somebody saw her before", ada, cleo.ID, at.Etag, nil)
		if _, err := b.GetBoard(actx, arc, one); !errors.Is(err, core.ErrNotFound) {
			t.Errorf("Ada opens a leaver's board: %v", err)
		}
		v, a, err := s.ShareBoards(itestCtx(t), as(ada), b, cleo.ID, off.Etag, "req-7")
		if err != nil || v.Boards != 0 || a.Boards != 2 || !strings.HasPrefix(a.Title, "From Cleo Marsh Cleo") || len(a.Title) > 100 {
			t.Fatalf("share: %+v %+v %v", v, a, err)
		}
		bctx, brc := request(t, s.o.Org, ben)
		if got := titles(treeOf(t, b, bctx, brc)); got != a.Title+"/, Sub/, one, two" {
			t.Errorf("Ben sees %s", got)
		}
		// What she wrote before the move stays hers.
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM boards WHERE uid = ANY($1) AND shared_version = head_version", []string{one, two}); n != 2 {
			t.Errorf("%d boards remember when they were shared", n)
		}
		if got := storetest.QueryString(t, tdb.SuperURL, "SELECT actor_id::text || ' ' || request_id || ' ' || (diff->>'boards') || ' ' || (diff->>'folder') FROM audit_events WHERE action = 'user.boards_share' AND resource_id = $1", cleo.ID.String()); got != ada.ID.String()+" req-7 2 "+a.Folder {
			t.Errorf("audit: %s", got)
		}
		// Somebody whose list is old is told, and with a new one that nothing is left; neither writes anything.
		before = state()
		if v.Etag == off.Etag {
			t.Error("the user reads as before their boards went")
		}
		refuse("a second administrator with an old list", ada, cleo.ID, off.Etag, nil)
		refuse("again", ada, cleo.ID, v.Etag, core.ErrNoPersonalBoards)
		if after := state(); after != before {
			t.Error("a second share or delete wrote something")
		}

		// Another comes back, works on, and leaves for good.
		dora := addUser(t, s, "dora@example.org", "Dora", core.RoleEditor, benPass)
		dctx, drc := request(t, s.o.Org, dora)
		boardIn(t, b, dctx, drc, "secret", folderIn(t, b, dctx, drc, "Mine", core.PersonalFolder))
		off, err = s.EditUser(itestCtx(t), as(ada), own(ada, adaPass), dora.ID, dora.Etag+1, UserEdit{Active: ptr(false)}, "")
		if err != nil {
			t.Fatal(err)
		}
		gone, n, err := s.DeleteBoards(itestCtx(t), as(ada), b, dora.ID, off.Etag, "")
		if err != nil || n != 1 || gone.Etag == off.Etag {
			t.Fatalf("delete: %d, etag %d after %d, %v", n, gone.Etag, off.Etag, err)
		}
		refuse("deleted again", ada, dora.ID, gone.Etag, core.ErrNoPersonalBoards)
		if _, err := s.EditUser(itestCtx(t), as(ada), own(ada, adaPass), dora.ID, gone.Etag, UserEdit{Active: ptr(true)}, ""); err != nil {
			t.Fatal(err)
		}
		if got := titles(treeOf(t, b, dctx, drc)); strings.Contains(got, "secret") || strings.Contains(got, "Mine") {
			t.Errorf("Dora, back again, sees %s", got)
		}
		boardIn(t, b, dctx, drc, "new", core.PersonalFolder)
		if got := treeOf(t, b, actx, arc); !slices.ContainsFunc(got.Boards, func(x core.TreeBoard) bool { return x.UID == mine }) || strings.Contains(titles(got), "secret") || strings.Contains(titles(got), "new") {
			t.Errorf("Ada sees %s", titles(got))
		}
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE action = 'user.boards_delete' AND diff->>'boards' = '1'"); n != 1 {
			t.Errorf("%d audit events of the deletion", n)
		}
	})
}

// Boards that a leaver's last requests make while their area is being shared: each is in the shared folder with its earlier versions
// remembered as private, or in an area of their own again. None is in Shared as if it always had been.
func TestLeaverShareRace(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		s := node(t, tdb.AppURL, Options{On: true})
		b := boards.New(s.o.DB, nil)
		setSwitch(t, tdb, true)
		cleo := addUser(t, s, "cleo@example.org", "Cleo", core.RoleEditor, adaPass)
		ctx, rc := request(t, s.o.Org, cleo)
		storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = false WHERE id = $1", cleo.ID)
		shared, made := 0, 0
		for round := range 40 {
			sub := folderIn(t, b, ctx, rc, "Sub", core.PersonalFolder)
			boardIn(t, b, ctx, rc, "first", sub)
			var wg sync.WaitGroup
			errs := make([]error, 6)
			for i := range errs {
				wg.Go(func() {
					time.Sleep(time.Duration(i*round%12) * time.Millisecond)
					to := core.PersonalFolder
					if i%2 == 0 {
						to = sub
					}
					_, errs[i] = b.CreateBoardIn(ctx, rc, fmt.Appendf(nil, `{"title":"late %d","panels":[],"sections":[]}`, i), to)
				})
			}
			time.Sleep(time.Duration(round%7) * time.Millisecond)
			if _, a, err := s.ShareBoards(itestCtx(t), as(ada), b, cleo.ID, viewOf(t, s, ada, cleo.ID).Etag, ""); err != nil {
				t.Fatalf("round %d: %v", round, err)
			} else {
				shared += int(a.Boards)
			}
			wg.Wait()
			for i, err := range errs {
				var fe *core.FolderError
				switch {
				case err == nil:
					made++
				case i%2 != 0 || !errors.As(err, &fe):
					t.Fatalf("round %d: %v", round, err)
				}
			}
			// One made in the folder once that is shared is a shared board from the start: its audit event says what it holds.
			if n := storetest.QueryInt(t, tdb.SuperURL, `SELECT count(*) FROM boards b JOIN folders f ON f.id = b.folder_id WHERE f.owner_id IS NULL AND b.shared_version IS NULL
				AND EXISTS (SELECT 1 FROM audit_events a WHERE a.action = 'board.create' AND a.resource_id = b.uid AND a.diff IS NULL)`); n != 0 {
				t.Fatalf("round %d: %d boards made in Personal are in Shared as if they had always been", round, n)
			}
		}
		if made == 0 || shared <= 40 {
			t.Errorf("%d late boards, %d shared: nothing met", made, shared)
		}
	})
}
