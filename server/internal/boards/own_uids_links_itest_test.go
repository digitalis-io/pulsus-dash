//go:build itest

package boards_test

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:own-uid-links: an alert rule that was linked to a deleted board isn't linked to the next board of that uid, whatever is saved
// later, until the link is made anew; a link that was made after the deletion is meant for the new board.
func TestOwnUIDLinks(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newLinkEnv(t, c)
			ctx, rc, bs, rs := linkCtx(t), e.rc(), boards.New(e.app, nil), rules.New(e.app, nil)
			board := func(title string) core.Board {
				t.Helper()
				b, err := bs.CreateBoardAs(ctx, rc, boardSpec(t, title, "rate(x[5m])"), core.RootFolder, "checkout")
				if err != nil {
					t.Fatal(err)
				}
				return b
			}
			rule := func(uid string, spec []byte) core.AlertRule {
				t.Helper()
				r, err := rs.CreateRuleKeyed(ctx, rc, spec, "", nil, core.RuleCreateOptions{UID: uid})
				if err != nil {
					t.Fatal(err)
				}
				return r.Rule
			}
			save := func(uid string, etag int64, change func(*rulespec.Rule)) core.AlertRule {
				t.Helper()
				r, err := rs.GetRule(ctx, rc, uid)
				if err != nil {
					t.Fatal(err)
				}
				var spec rulespec.Rule
				if err := json.Unmarshal(r.Spec, &spec); err != nil {
					t.Fatal(err)
				}
				change(&spec)
				raw, err := json.Marshal(spec)
				if err != nil {
					t.Fatal(err)
				}
				res, err := rs.SaveRule(ctx, rc, uid, etag, raw)
				if err != nil {
					t.Fatal(err)
				}
				return res.Rule
			}
			want := func(when, uid, state string) {
				t.Helper()
				if got := e.state(t, uid, "checkout"); got != state {
					t.Errorf("%s: %s is %s, want %s", when, uid, got, state)
				}
			}
			listed := func() int {
				items, _, _, err := rs.ListRules(ctx, rc, core.RuleFilter{Board: "checkout", Readable: core.RuleSet{All: true}, Limit: 50})
				if err != nil {
					t.Fatal(err)
				}
				return len(items)
			}

			// gone is the board that a link was made for, once that is deleted.
			gone := func(uid string) string {
				return storetest.QueryString(t, e.tdb.SuperURL, `SELECT coalesce((SELECT b.title FROM boards b WHERE b.id = l.board_gone_id), 'none') FROM alert_rule_links l JOIN alert_rules r ON r.id = l.rule_id WHERE r.uid = $1`, uid)
			}

			first := board("Old")
			rule("before", ruleOn(t, "Before", "checkout"))
			want("linked", "before", "inSync@1")
			if err := bs.DeleteBoard(ctx, rc, "checkout", first.ETag); err != nil {
				t.Fatal(err)
			}
			want("deleted", "before", "unlinked·boardDeleted@1")
			rule("after", ruleOn(t, "After", "checkout"))
			want("made after the deletion", "after", "unlinked·boardDeleted@1")

			again := board("New")
			want("the uid used again", "before", "unlinked·boardDeleted@1")
			want("the uid used again", "after", "inSync@1")
			if n := listed(); n != 1 {
				t.Errorf("%d rules are on the new board, want 1", n)
			}
			r, err := rs.GetRule(ctx, rc, "before")
			if err != nil || len(r.LinkStatus) != 1 || r.LinkStatus[0].BoardTitle != nil {
				t.Errorf("the old link shows the new board: %+v, %v", r.LinkStatus, err)
			}
			d, err := rs.LinkDrift(ctx, rc, "before", "checkout", "p-1")
			if err != nil || d.Status.State != core.LinkUnlinked || d.Status.Reason != linkstate.ReasonBoardDeleted || d.BoardVersion != nil {
				t.Errorf("drift = %+v, %v", d.Status, err)
			}
			if _, err := rs.ResyncLink(ctx, rc, "before", "checkout", "p-1", 1, nil); !errors.Is(err, core.ErrLinkUnlinked) {
				t.Errorf("a re-sync from the new board: %v", err)
			}

			// Neither a save of the board nor one of the rule, nor the sweeper, links them.
			if _, err := bs.SaveBoard(ctx, rc, "checkout", again.ETag, boardSpec(t, "New 2", "rate(x[5m])"), ""); err != nil {
				t.Fatal(err)
			}
			want("the board saved", "before", "unlinked·boardDeleted@2")
			want("the board saved", "after", "inSync@2")
			save("before", 1, func(s *rulespec.Rule) { s.Title = "Before 2" })
			want("the rule saved", "before", "unlinked·boardDeleted@2")
			if b, a := gone("before"), gone("after"); b != "Old" || a != "none" {
				t.Errorf("the links were made for %s and %s, which are deleted; want Old and none", b, a)
			}
			if n, err := linkstate.NewSweeper(e.app, nil, linkstate.SweepOptions{}).Pass(ctx); err != nil || n != 0 {
				t.Errorf("the sweeper found %d boards to look at, %v; want 0", n, err)
			}

			// The link taken out and put in again is one to the new board.
			var link rulespec.Link
			save("before", 2, func(s *rulespec.Rule) { link, s.Links = s.Links[0], nil })
			save("before", 3, func(s *rulespec.Rule) { s.Links = []rulespec.Link{link} })
			want("linked anew", "before", "inSync@2")
			if b := gone("before"); b != "none" {
				t.Errorf("the link made anew is for the deleted board %s", b)
			}

			// A rule that comes back after the deletion with its board: as one made then.
			b, err := bs.GetBoard(ctx, rc, "checkout")
			if err != nil {
				t.Fatal(err)
			}
			if err := bs.DeleteBoard(ctx, rc, "checkout", b.ETag); err != nil {
				t.Fatal(err)
			}
			if err := rs.DeleteRule(ctx, rc, "after", 1); err != nil {
				t.Fatal(err)
			}
			rule("after", ruleOn(t, "After", "checkout"))
			board("Newest")
			want("all made again", "after", "inSync@1")
			want("all made again", "before", "unlinked·boardDeleted@1")
		})
	}
}

// A rule that itself came back while the board was live is linked to it like any other: it isn't linked to the next board of the uid.
func TestOwnUIDLinksOfRestoredRule(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newLinkEnv(t, c)
			ctx, rc, bs, rs := linkCtx(t), e.rc(), boards.New(e.app, nil), rules.New(e.app, nil)
			board := func(title string) core.Board {
				t.Helper()
				b, err := bs.CreateBoardAs(ctx, rc, boardSpec(t, title, "rate(x[5m])"), core.RootFolder, "checkout")
				if err != nil {
					t.Fatal(err)
				}
				return b
			}
			first := board("Old")
			for i := range 2 {
				if _, err := rs.CreateRuleKeyed(ctx, rc, ruleOn(t, "R", "checkout"), "", nil, core.RuleCreateOptions{UID: "r"}); err != nil {
					t.Fatal(err)
				}
				if i == 0 {
					if err := rs.DeleteRule(ctx, rc, "r", 1); err != nil {
						t.Fatal(err)
					}
				}
			}
			if got := e.state(t, "r", "checkout"); got != "inSync@1" {
				t.Fatalf("on the live board: %s", got)
			}
			if err := bs.DeleteBoard(ctx, rc, "checkout", first.ETag); err != nil {
				t.Fatal(err)
			}
			board("New")
			if got := e.state(t, "r", "checkout"); got != "unlinked·boardDeleted@1" {
				t.Errorf("on the next board of the uid: %s", got)
			}
		})
	}
}

// A link that is made while the board's delete waits for the board's row is a link to the deleted board.
func TestOwnUIDLinkBesideDelete(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newLinkEnv(t, c)
			ctx, rc, bs, rs := linkCtx(t), e.rc(), boards.New(e.app, nil), rules.New(e.app, nil)
			b, err := bs.CreateBoardAs(ctx, rc, boardSpec(t, "Old", "rate(x[5m])"), core.RootFolder, "checkout")
			if err != nil {
				t.Fatal(err)
			}
			free := storetest.InTx(t, e.tdb.SuperURL, "UPDATE boards SET title = title WHERE uid = 'checkout'")
			done := make(chan error, 1)
			go func() { done <- bs.DeleteBoard(ctx, rc, "checkout", b.ETag) }()
			deadline := time.Now().Add(30 * time.Second)
			for storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") == 0 {
				if time.Now().After(deadline) {
					t.Fatal("the delete doesn't wait")
				}
				time.Sleep(20 * time.Millisecond)
			}
			if _, err := rs.CreateRuleKeyed(ctx, rc, ruleOn(t, "R", "checkout"), "", nil, core.RuleCreateOptions{UID: "r"}); err != nil {
				t.Fatal(err)
			}
			free()
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			if _, err := bs.CreateBoardAs(ctx, rc, boardSpec(t, "New", "rate(x[5m])"), core.RootFolder, "checkout"); err != nil {
				t.Fatal(err)
			}
			if got := e.state(t, "r", "checkout"); got != "unlinked·boardDeleted@1" {
				t.Errorf("on the next board of the uid: %s", got)
			}
		})
	}
}

// A board deleted before migration 52 says nothing of which links are older than that: none binds to the next board of the uid.
func TestOwnUIDLinksDeletedBefore(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newLinkEnv(t, c)
			ctx, rc, bs, rs := linkCtx(t), e.rc(), boards.New(e.app, nil), rules.New(e.app, nil)
			if _, err := bs.CreateBoardAs(ctx, rc, boardSpec(t, "Old", "rate(x[5m])"), core.RootFolder, "checkout"); err != nil {
				t.Fatal(err)
			}
			for _, uid := range []string{"before", "after"} {
				if _, err := rs.CreateRuleKeyed(ctx, rc, ruleOn(t, uid, "checkout"), "", nil, core.RuleCreateOptions{UID: uid}); err != nil {
					t.Fatal(err)
				}
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE boards SET deleted_at = now(), etag = etag + 1 WHERE uid = 'checkout' AND deleted_at IS NULL")
			}
			if _, err := bs.CreateBoardAs(ctx, rc, boardSpec(t, "New", "rate(x[5m])"), core.RootFolder, "checkout"); err != nil {
				t.Fatal(err)
			}
			for _, uid := range []string{"before", "after"} {
				if got := e.state(t, uid, "checkout"); got != "unlinked·boardDeleted@1" {
					t.Errorf("%s: %s", uid, got)
				}
			}
		})
	}
}
