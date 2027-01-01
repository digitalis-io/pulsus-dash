//go:build itest

package boards_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/ruleyaml"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The areas Shared and Personal beside the alert rules (#879, ALR-101): a personal board is a missing
// board and a personal folder an unknown one, for their owner too.

// areaEnv is a linkEnv with the two services and a user.
type areaEnv struct {
	*linkEnv
	boards *boards.Service
	rules  *rules.Service
	user   *core.RequestCtx
}

func newAreaEnv(t *testing.T, c storetest.Cluster) *areaEnv {
	t.Helper()
	e := &areaEnv{linkEnv: newLinkEnv(t, c)}
	e.boards, e.rules = boards.New(e.app, nil), rules.New(e.app, nil)
	e.user = e.rc()
	e.user.Actor = core.Actor{Kind: core.ActorUser, ID: uuid.New(), Name: "Someone"}
	return e
}

func (e *areaEnv) folder(t *testing.T, title, parent string) string {
	t.Helper()
	f, err := e.boards.CreateFolder(linkCtx(t), e.user, title, parent)
	if err != nil {
		t.Fatalf("folder %q in %s: %v", title, parent, err)
	}
	return f.UID
}

func (e *areaEnv) board(t *testing.T, title, folder string) string {
	t.Helper()
	b, err := e.boards.CreateBoardIn(linkCtx(t), e.user, boardSpec(t, title, "rate(x[5m])"), folder)
	if err != nil {
		t.Fatalf("board %q in %s: %v", title, folder, err)
	}
	return b.UID
}

func (e *areaEnv) rule(t *testing.T, title string, links ...string) string {
	t.Helper()
	r, err := e.rules.CreateRule(linkCtx(t), e.user, ruleOn(t, title, links...))
	if err != nil {
		t.Fatalf("rule %q: %v", title, err)
	}
	return r.UID
}

// file puts rules into a folder, as an import does.
func (e *areaEnv) file(t *testing.T, folder string, uids ...string) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET folder_id = (SELECT id FROM folders WHERE uid = $1) WHERE uid = ANY($2)", folder, uids)
}

func (e *areaEnv) move(t *testing.T, folder, to string, confirm bool) error {
	t.Helper()
	_, err := e.boards.UpdateFolder(linkCtx(t), e.user, folder, core.FolderChange{Parent: &to, Confirm: confirm})
	return err
}

// ruleRows is every rule but its folder, with its versions: what a move of its folder leaves.
func (e *areaEnv) ruleRows(t *testing.T) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, `SELECT (SELECT coalesce(string_agg((to_jsonb(r) - 'folder_id')::text, ',' ORDER BY id), '') FROM alert_rules r)
		|| (SELECT coalesce(string_agg(v::text, ',' ORDER BY rule_id, version), '') FROM alert_rule_versions v)`)
}

func (e *areaEnv) folderOf(t *testing.T, rule string) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, "SELECT f.uid FROM alert_rules r JOIN folders f ON f.id = r.folder_id WHERE r.uid = $1", rule)
}

// sweep is one pass of the link sweeper: how many boards it evaluated.
func (e *areaEnv) sweep(ctx context.Context) (int, error) {
	return linkstate.NewSweeper(e.app, nil, linkstate.SweepOptions{}).Pass(ctx)
}

// doc is one import document of a rule.
func doc(t *testing.T, uid, folder string, spec []byte) string {
	t.Helper()
	b, err := ruleyaml.Document(ruleyaml.Doc{UID: uid, Folder: folder, Spec: spec})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// tried is the first item of a dry run of an import: its action and its reason.
func (e *areaEnv) tried(t *testing.T, body string) string {
	t.Helper()
	rep, err := e.rules.ImportRules(linkCtx(t), e.user, []byte(body), core.RuleImportRequest{DryRun: true})
	if err != nil || len(rep.Items) != 1 {
		t.Fatalf("dry run: %d items, %v", len(rep.Items), err)
	}
	return string(rep.Items[0].Action) + " " + string(rep.Items[0].Reason)
}

// itest:personal-alerts
func TestPersonalAlerts(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newAreaEnv(t, c)
			ctx := linkCtx(t)
			mine, shared := e.board(t, "Mine", core.PersonalFolder), e.board(t, "Lag", core.RootFolder)

			// A link to a personal board is stored as one to no board, also after the board is saved.
			r1 := e.rule(t, "on mine", mine)
			if _, err := e.boards.SaveBoard(ctx, e.user, mine, 1, boardSpec(t, "Mine 2", "rate(x[5m])"), ""); err != nil {
				t.Fatal(err)
			}
			if s := e.state(t, r1, mine); s != "unlinked·boardMissing@0" {
				t.Errorf("a link to a personal board is %s", s)
			}
			// So the sweeper has nothing to do, and repairs what the previous release wrote.
			if n, err := e.sweep(ctx); err != nil || n != 0 {
				t.Errorf("a pass evaluated %d boards, %v; want none", n, err)
			}
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_rule_links SET link_state = 'inSync', unlinked_reason = NULL, panel_query_hash = source_query_hash, checked_board_version = 2`)
			if n, err := e.sweep(ctx); err != nil || n != 1 {
				t.Errorf("a pass evaluated %d boards, %v; want 1", n, err)
			}
			if s := e.state(t, r1, mine); s != "unlinked·boardMissing@0" {
				t.Errorf("after the pass the link is %s", s)
			}

			// A linked board that goes to Personal: the rule stays as it was, its link is missing, and comes back.
			r2 := e.rule(t, "on lag", shared)
			before := e.ruleRows(t)
			if s := e.state(t, r2, shared); s != "inSync@1" {
				t.Fatalf("a link to a shared board is %s", s)
			}
			for _, x := range [][2]string{{core.PersonalFolder, "unlinked·boardMissing@0"}, {core.RootFolder, "inSync@1"}} {
				if err := e.boards.MoveBoard(ctx, e.user, shared, core.BoardMove{Folder: x[0], Confirm: true}); err != nil {
					t.Fatal(err)
				}
				if s := e.state(t, r2, shared); s != x[1] {
					t.Errorf("in %s the link is %s, want %s", x[0], s, x[1])
				}
			}
			if after := e.ruleRows(t); after != before {
				t.Errorf("the moves of a linked board changed\n%s\nto\n%s", before, after)
			}
			// A deleted board of Shared stays a deleted board, one of Personal is missing.
			gone := e.board(t, "Gone", core.RootFolder)
			r3 := e.rule(t, "on gone", gone)
			if err := e.boards.DeleteBoard(ctx, e.user, gone, 1); err != nil {
				t.Fatal(err)
			}
			if s := e.state(t, r3, gone); s != "unlinked·boardDeleted@1" {
				t.Errorf("a link to a deleted board is %s", s)
			}
			if err := e.boards.DeleteBoard(ctx, e.user, mine, 2); err != nil {
				t.Fatal(err)
			}
			if s := e.state(t, r1, mine); s != "unlinked·boardMissing@0" {
				t.Errorf("a link to a deleted personal board is %s", s)
			}

			// Rules filed in a folder that goes to Personal, one in a subfolder and one in a deleted folder of it.
			f := e.folder(t, "Kafka", core.RootFolder)
			sub := e.folder(t, "Brokers", f)
			old := e.folder(t, "Old", sub)
			if _, err := e.boards.DeleteFolder(ctx, e.user, old, core.FolderDelete{}); err != nil {
				t.Fatal(err)
			}
			live1, live2, dead, inOld := e.rule(t, "one"), e.rule(t, "two"), e.rule(t, "dead"), e.rule(t, "in old")
			e.file(t, f, live1, dead)
			e.file(t, sub, live2)
			e.file(t, old, inOld)
			if err := e.rules.DeleteRule(ctx, e.user, dead, 1); err != nil {
				t.Fatal(err)
			}
			before = e.ruleRows(t)
			filed := doc(t, live1, f, ruleOn(t, "one"))
			if got := e.tried(t, filed); got != "unchanged " {
				t.Errorf("an import that names the shared folder: %s", got)
			}
			if err := e.move(t, f, core.PersonalFolder, true); err != nil {
				t.Fatal(err)
			}
			for _, uid := range []string{live1, live2, dead, inOld} {
				if got := e.folderOf(t, uid); got != core.RootFolder {
					t.Errorf("rule %s is in %s, want root", uid, got)
				}
			}
			if after := e.ruleRows(t); after != before {
				t.Errorf("the refiling changed\n%s\nto\n%s", before, after)
			}
			// The owner's name for the folder shows nowhere, and the folder is unknown to an import.
			title := "Secret"
			if _, err := e.boards.UpdateFolder(ctx, e.user, f, core.FolderChange{Title: &title}); err != nil {
				t.Fatal(err)
			}
			options := func() string {
				items, _, err := e.rules.RuleFilterOptions(ctx, e.user, core.RuleOptionsQuery{Field: core.RuleOptionFolder, Limit: 50, Readable: core.AllRules})
				if err != nil {
					t.Fatal(err)
				}
				var out []string
				for _, o := range items {
					out = append(out, o.Value+"="+o.Label)
				}
				return strings.Join(out, " ")
			}
			if got := options(); got != "root=Root" {
				t.Errorf("folder options %q", got)
			}
			for _, name := range []string{f, sub, core.PersonalFolder, e.personalRoot(t)} {
				for uid, folder := range map[string]string{live1: name, "fresh": name} {
					if got := e.tried(t, doc(t, uid, folder, ruleOn(t, "one"))); got != "refused unknownFolder" {
						t.Errorf("an import of %s that names a personal folder: %s", uid, got)
					}
				}
			}
			// A rule that is in a personal folder all the same (a race, the previous release) reads as one at
			// Shared's top level.
			e.file(t, sub, live2)
			got, err := e.rules.GetRule(ctx, e.user, live2)
			if err != nil || got.Folder != core.RootFolder {
				t.Errorf("a rule left in a personal folder is in %q, %v", got.Folder, err)
			}
			if got := options(); got != "root=Root" {
				t.Errorf("folder options with such a rule %q", got)
			}
			for folder, want := range map[string]bool{core.RootFolder: true, sub: false} {
				x, err := e.rules.ExportRules(ctx, e.user, core.RuleFilter{Folder: folder, Readable: core.AllRules})
				if err != nil {
					t.Fatal(err)
				}
				at := slices.IndexFunc(x.Docs, func(d core.RuleExportDoc) bool { return d.UID == live2 })
				if (at >= 0) != want || (at >= 0 && x.Docs[at].Folder != core.RootFolder) || (!want && len(x.Docs) > 0) {
					t.Errorf("the export of %s: %+v", folder, x.Docs)
				}
			}
			if got := e.tried(t, doc(t, live2, core.RootFolder, ruleOn(t, "two"))); got != "unchanged " {
				t.Errorf("a re-import of such a rule: %s", got)
			}
			body := []byte(doc(t, live2, core.RootFolder, ruleOn(t, "two, imported")))
			dry, err := e.rules.ImportRules(ctx, e.user, body, core.RuleImportRequest{DryRun: true})
			if err != nil {
				t.Fatal(err)
			}
			if rep, err := e.rules.ImportRules(ctx, e.user, body, core.RuleImportRequest{Digest: dry.Digest}); err != nil {
				t.Errorf("the import of such a rule: %+v, %v", rep, err)
			}
			live := e.board(t, "Live", core.PersonalFolder)
			e.statements(t, live2, e.rule(t, "on live", live), live, sub)
			if err := e.boards.MoveBoard(ctx, e.user, live, core.BoardMove{Folder: core.RootFolder}); err != nil {
				t.Fatal(err)
			}
			// Back in Shared the folder has its name again and the refiled rules stay where they are.
			if err := e.move(t, f, core.RootFolder, false); err != nil {
				t.Fatal(err)
			}
			if got := e.folderOf(t, live1); got != core.RootFolder {
				t.Errorf("back in Shared the rule is in %s", got)
			}
		})
	}
}

// statements asks the statements that the service calls only after a check of its own, or re-checks an
// option with: the rule in is filed in the personal folder, and the rule on links to the personal board.
func (e *areaEnv) statements(t *testing.T, in, on, board, folder string) {
	t.Helper()
	rule := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM alert_rules WHERE uid = $1", on))
	err := e.app.Tx(linkCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
		if ps, err := tx.EventPanels(ctx, rule); err != nil || len(ps) != 0 {
			t.Errorf("the panels of a rule on a personal board: %+v, %v", ps, err)
		}
		for _, x := range []struct {
			f    core.RuleFilter
			some bool
		}{{core.RuleFilter{Board: board}, false}, {core.RuleFilter{Folder: folder}, false}, {core.RuleFilter{Folder: core.RootFolder}, true}} {
			x.f.Readable, x.f.Limit = core.AllRules, 50
			items, _, n, err := tx.ListRules(ctx, x.f)
			if err != nil {
				return err
			}
			listed := slices.ContainsFunc(items, func(r core.RuleListItem) bool { return r.UID == in })
			if listed != x.some || (len(items) > 0) != x.some || n.Linked+n.Standalone != int64(len(items)) {
				t.Errorf("rules with board %q, folder %q: %d listed, the rule %v, facets %+v", x.f.Board, x.f.Folder, len(items), listed, n)
			}
		}
		for _, x := range []struct {
			field core.RuleOptionField
			value string
			some  bool
		}{{core.RuleOptionBoard, board, false}, {core.RuleOptionFolder, folder, false}, {core.RuleOptionFolder, core.RootFolder, true}} {
			refs, err := tx.OptionContributors(ctx, core.RuleOptionsQuery{Field: x.field, Readable: core.AllRules}, x.value, uuid.Nil, 50)
			if err != nil {
				return err
			}
			if got := slices.ContainsFunc(refs, func(r core.RuleAuthzRef) bool { return r.UID == in }); got != x.some || (len(refs) > 0) != x.some {
				t.Errorf("contributors to %s %q: %+v", x.field, x.value, refs)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// personalRoot is the uid of the user's own root, which no answer gives.
func (e *areaEnv) personalRoot(t *testing.T) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, "SELECT uid FROM folders WHERE owner_id = $1 AND parent_id IS NULL", e.user.Actor.ID)
}

// Part of itest:signin-local-personal and itest:leaver-boards (#60 part E): alert rules find the boards of an area that is shared as a
// whole, a deleted one as deleted, and only a leaver's boards forget what came before.
func TestSharedAreaLinks(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newAreaEnv(t, c)
			leaver := e.user
			e.user = e.rc()
			owner, err := store.Open(linkCtx(t), e.tdb.OwnerURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(owner.Close)
			for _, x := range []struct {
				who   *core.RequestCtx
				share func(ctx context.Context, tx *store.OrgTx) (core.AreaShared, error)
				db    *store.Db
				since string
			}{
				{e.rc(), func(ctx context.Context, tx *store.OrgTx) (core.AreaShared, error) {
					a, _, err := boards.New(owner, nil).ShareLocalArea(ctx, tx)
					return a, err
				}, owner, "null"},
				{leaver, func(ctx context.Context, tx *store.OrgTx) (core.AreaShared, error) {
					return e.boards.ShareLeaver(ctx, tx, core.LocalActor(), core.User{ID: leaver.Actor.ID, Name: "Cleo"})
				}, e.app, "1"},
			} {
				e.user = x.who
				sub := e.folder(t, "Sub", core.PersonalFolder)
				board, dead := e.board(t, "Lag", sub), e.board(t, "Dead", core.PersonalFolder)
				rule := e.rule(t, "on both", board, dead)
				if err := e.boards.DeleteBoard(linkCtx(t), e.user, dead, 1); err != nil {
					t.Fatal(err)
				}
				if s := e.state(t, rule, board); s != "unlinked·boardMissing@0" {
					t.Fatalf("before: %s", s)
				}
				storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO users (org_id, id, email, display_name, role, active) VALUES ($1, $2, 'cleo@example.org', 'Cleo', 'editor', false) ON CONFLICT DO NOTHING", uuid.UUID(e.org), leaver.Actor.ID)
				var a core.AreaShared
				if err := x.db.Tx(linkCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
					var err error
					a, err = x.share(ctx, tx)
					return err
				}); err != nil || a.Boards != 1 {
					t.Fatalf("share: %+v, %v", a, err)
				}
				if s, d := e.state(t, rule, board), e.state(t, rule, dead); s != "inSync@1" || d != "unlinked·boardDeleted@1" {
					t.Errorf("%s: the links are %s and %s", a.Title, s, d)
				}
				if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT coalesce(shared_version::text, 'null') FROM boards WHERE uid = $1", board); got != x.since {
					t.Errorf("%s: shared_version is %s, want %s", a.Title, got, x.since)
				}
				if n, err := e.sweep(linkCtx(t)); err != nil || n != 0 {
					t.Errorf("the sweeper had %d boards left, %v", n, err)
				}
			}
		})
	}
}

// Deleted boards that no rule links to don't count against what one move may take: nobody could get rid of them.
func TestSharedAreaDeletedBoards(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newAreaEnv(t, c)
			e.user = e.rc()
			owner, err := store.Open(linkCtx(t), e.tdb.OwnerURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(owner.Close)
			for i := range 4 {
				uid := e.board(t, fmt.Sprint("b", i), core.PersonalFolder)
				if i > 1 {
					if err := e.boards.DeleteBoard(linkCtx(t), e.user, uid, 1); err != nil {
						t.Fatal(err)
					}
				}
			}
			share := func(most int) (core.AreaShared, error) {
				s := boards.New(owner, nil)
				s.SetMoveMax(most)
				var a core.AreaShared
				err := owner.Tx(linkCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
					var err error
					a, _, err = s.ShareLocalArea(ctx, tx)
					return err
				})
				return a, err
			}
			var fe *core.FolderError
			if _, err := share(1); !errors.As(err, &fe) || fe.Key != core.FolderMoveTooLarge {
				t.Errorf("two live boards of one allowed: %v", err)
			}
			if a, err := share(2); err != nil || a.Boards != 2 {
				t.Errorf("two live and two deleted boards of two allowed: %+v, %v", a, err)
			}
		})
	}
}

// oneTeam reads the rules of one team; it may do everything else.
type oneTeam struct {
	authz.Roles
	team string
}

func (o oneTeam) RuleAllowed(_ context.Context, _ *core.RequestCtx, _ core.Permission, r core.RuleAuthzRef) (bool, error) {
	return r.OwnerTeam == o.team, nil
}

// itest:area-confirm: what a move takes from others is asked first, counted under its locks.
func TestAreaConfirm(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newAreaEnv(t, c)
			f := e.folder(t, "Kafka", core.RootFolder)
			sub := e.folder(t, "Brokers", f)
			b1, b2 := e.board(t, "one", f), e.board(t, "two", sub)
			e.board(t, "three", sub)
			alone := e.board(t, "alone", core.RootFolder)
			e.rule(t, "both", b1, b2)
			e.rule(t, "second", b2)
			filed, dead := e.rule(t, "filed"), e.rule(t, "dead")
			e.file(t, sub, filed, dead)
			if err := e.rules.DeleteRule(linkCtx(t), e.user, dead, 1); err != nil {
				t.Fatal(err)
			}
			rows := func() string {
				return storetest.QueryString(t, e.tdb.SuperURL, `SELECT (SELECT string_agg(f::text, ',' ORDER BY id) FROM folders f) || (SELECT string_agg(b::text, ',' ORDER BY id) FROM boards b)
					|| (SELECT string_agg(r::text, ',' ORDER BY id) FROM alert_rules r) || (SELECT string_agg(l::text, ',' ORDER BY l::text) FROM alert_rule_links l) || (SELECT count(*) FROM audit_events)`)
			}
			// Personal is private once people sign in.
			svc := func(a core.Authorizer, private bool) *boards.Service {
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE install_state SET sign_in_since = CASE WHEN $1 THEN now() END", private)
				return boards.NewWith(e.app, nil, boards.Options{Authz: a})
			}
			ctx := store.WithViewer(linkCtx(t), e.user.Actor.ID)
			all, none := oneTeam{team: "payments"}, oneTeam{team: "search"}
			personal, root := core.PersonalFolder, core.RootFolder
			before := rows()
			for _, x := range []struct {
				name    string
				a       core.Authorizer
				private bool
				board   string
				want    *core.MoveConfirmError
			}{
				{"readable rules", all, false, "", &core.MoveConfirmError{Boards: 3, Links: core.RuleCount{Count: 2}, Filed: core.RuleCount{Count: 1}}},
				{"rules the mover can't read", none, false, "", &core.MoveConfirmError{Boards: 3, Links: core.RuleCount{Hidden: true}, Filed: core.RuleCount{Hidden: true}}},
				{"one board", all, false, b2, &core.MoveConfirmError{Boards: 1, Links: core.RuleCount{Count: 2}}},
				{"one board, rules the mover can't read", none, false, b2, &core.MoveConfirmError{Boards: 1, Links: core.RuleCount{Hidden: true}}},
				{"a board without rules, once people sign in", all, true, alone, &core.MoveConfirmError{Boards: 1}},
			} {
				s := svc(x.a, x.private)
				var err error
				if x.board != "" {
					err = s.MoveBoard(ctx, e.user, x.board, core.BoardMove{Folder: personal})
				} else {
					_, err = s.UpdateFolder(ctx, e.user, f, core.FolderChange{Parent: &personal})
				}
				var ce *core.MoveConfirmError
				if !errors.As(err, &ce) || *ce != *x.want {
					t.Errorf("%s: %v %+v, want %+v", x.name, err, ce, x.want)
				}
			}
			if after := rows(); after != before {
				t.Errorf("a refused move wrote:\n%s\nbefore\n%s", after, before)
			}
			// Nothing to ask: no rule and no privacy, or a move that gives.
			s := svc(all, false)
			for _, to := range []string{personal, root, personal} {
				if err := s.MoveBoard(ctx, e.user, alone, core.BoardMove{Folder: to}); err != nil {
					t.Errorf("a board without rules to %s: %v", to, err)
				}
			}
			if err := svc(all, true).MoveBoard(ctx, e.user, alone, core.BoardMove{Folder: root, Shares: shows(1)}); err != nil {
				t.Errorf("sharing, once people sign in: %v", err)
			}
			if _, err := s.UpdateFolder(ctx, e.user, f, core.FolderChange{Parent: &personal, Confirm: true}); err != nil {
				t.Errorf("the confirmed move: %v", err)
			}
			// Inside Personal nothing is asked, once people sign in too; back by the number of its boards (TestAreaShare).
			svc(all, false)
			inner := e.folder(t, "Inner", personal)
			for _, x := range []struct {
				to string
				n  *int64
			}{{inner, nil}, {personal, nil}, {root, shows(3)}} {
				if _, err := svc(all, true).UpdateFolder(ctx, e.user, f, core.FolderChange{Parent: &x.to, Shares: x.n}); err != nil {
					t.Errorf("from Personal to %s: %v", x.to, err)
				}
			}
		})
	}
}

// itest:area-move-race: a folder goes to Personal beside a board made in it, a rule pinned to a board of
// it (also with a new panel), a save, a board's own move and a rule import. In no round a deadlock, a link
// in sync with a personal board, or a rule that answers from a personal folder. A board write that waited for the folder while that
// went to Personal is refused as if the folder were gone (store.ShareFolder), and leaves nothing.
func TestAreaMoveRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newAreaEnv(t, c)
			ctx := linkCtx(t)
			made, moved := 0, 0 // rounds in which the board write came through
			for round := range 50 {
				n := fmt.Sprint(round)
				f := e.folder(t, "F"+n, core.RootFolder)
				sub := e.folder(t, "S"+n, f)
				b1, b2 := e.board(t, "b1", f), e.board(t, "b2", sub)
				r1, r2, r3 := e.rule(t, "r1"), e.rule(t, "r2"), e.rule(t, "r3", b1, b2)
				e.file(t, sub, r1, r3)
				imported := doc(t, "new-"+n, sub, ruleOn(t, "new", b1)) + doc(t, r3, sub, ruleOn(t, "r3 renamed", b2, b1))
				rep, err := e.rules.ImportRules(ctx, e.user, []byte(imported), core.RuleImportRequest{DryRun: true})
				if err != nil {
					t.Fatal(err)
				}
				allowed := func(err error, keys ...string) error {
					var fe *core.FolderError
					if errors.As(err, &fe) && slices.Contains(keys, fe.Key) {
						return nil
					}
					if err != nil && slices.Contains(keys, "any") && !strings.Contains(err.Error(), "SQLSTATE") {
						return nil
					}
					return err
				}
				var late, stays bool // each written by one of the writes, read once all are done
				writes := map[string]func() error{
					"move": func() error { return e.move(t, f, core.PersonalFolder, true) },
					"create": func() error {
						_, err := e.boards.CreateBoardIn(ctx, e.user, boardSpec(t, "late"+n, "up"), sub)
						late = err == nil
						return allowed(err, core.BoardFolderUnknown)
					},
					"save": func() error {
						_, err := e.boards.SaveBoard(ctx, e.user, b1, 1, boardSpec(t, "saved", "rate(x[5m])"), "")
						return allowed(err, "any")
					},
					"board move": func() error {
						err := e.boards.MoveBoard(ctx, e.user, b2, core.BoardMove{Folder: f, Confirm: true})
						stays = err != nil
						return allowed(err, core.BoardFolderUnknown)
					},
					"pin": func() error {
						_, err := e.rules.PinLink(ctx, e.user, r1, 1, core.RulePin{Board: b1, Panel: "p-1", Refs: []string{"A"}})
						return allowed(err, "any")
					},
					"pin a new panel": func() error {
						_, err := e.rules.PinLink(ctx, e.user, r2, 1, core.RulePin{Board: b2, NewPanel: true})
						return allowed(err, "any")
					},
					"import": func() error {
						_, err := e.rules.ImportRules(ctx, e.user, []byte(imported), core.RuleImportRequest{Digest: rep.Digest})
						return allowed(err, "any")
					},
				}
				start := make(chan struct{})
				var wg sync.WaitGroup
				for name, w := range writes {
					wg.Add(1)
					go func() {
						defer wg.Done()
						<-start
						if err := w(); err != nil {
							t.Errorf("round %d, %s: %v", round, name, err)
						}
					}()
				}
				close(start)
				wg.Wait()
				if late {
					made++
				}
				if !stays {
					moved++
				}
				if there := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM boards WHERE title = $1", "late"+n) == 1; there != late {
					t.Errorf("round %d: the board is there: %v, its create succeeded: %v", round, there, late)
				}
				if in := storetest.QueryString(t, e.tdb.SuperURL, "SELECT f.uid FROM boards b JOIN folders f ON f.id = b.folder_id WHERE b.uid = $1", b2); (in == sub) != stays {
					t.Errorf("round %d: the board is in %s, its move was refused: %v", round, in, stays)
				}
				for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, `SELECT b.title, l.link_state, coalesce(l.unlinked_reason, '') FROM alert_rule_links l JOIN boards b ON b.uid = l.board_uid
					JOIN folders f ON f.id = b.folder_id WHERE f.owner_id IS NOT NULL AND l.unlinked_reason IS DISTINCT FROM 'boardMissing'`) {
					t.Errorf("round %d: a link to the personal board %s is %s %s", round, r[0], r[1], r[2])
				}
				if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM boards b JOIN folders f ON f.id = b.folder_id WHERE f.owner_id IS NULL"); n != 0 {
					t.Errorf("round %d: %d boards stayed in Shared", round, n)
				}
				x, err := e.rules.ExportRules(ctx, e.user, core.RuleFilter{Readable: core.AllRules})
				if err != nil {
					t.Fatal(err)
				}
				for _, d := range x.Docs {
					if d.Folder != core.RootFolder {
						t.Errorf("round %d: rule %s answers from %s", round, d.UID, d.Folder)
					}
				}
				if t.Failed() {
					return
				}
			}
			if made == 0 || moved == 0 {
				t.Errorf("of 50 rounds a board was made in %d and moved in %d: the writes never met", made, moved)
			}
		})
	}
}
