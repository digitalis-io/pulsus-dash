//go:build itest

package boards_test

import (
	"encoding/json"
	"errors"
	"testing"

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
			if n, err := linkstate.NewSweeper(e.app, nil, linkstate.SweepOptions{}).Pass(ctx); err != nil || n != 0 {
				t.Errorf("the sweeper found %d boards to look at, %v; want 0", n, err)
			}

			// The link taken out and put in again is one to the new board.
			var link rulespec.Link
			save("before", 2, func(s *rulespec.Rule) { link, s.Links = s.Links[0], nil })
			save("before", 3, func(s *rulespec.Rule) { s.Links = []rulespec.Link{link} })
			want("linked anew", "before", "inSync@2")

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
