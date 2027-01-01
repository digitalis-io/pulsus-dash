//go:build itest

package boards_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/boards"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The alert rules of a board that is restored or brought back (#990, T16-032, T16-033).

// panelsSpec is a board with a line panel for each "id query".
func panelsSpec(title string, panels ...string) []byte {
	var out []string
	for i, p := range panels {
		id, q, _ := strings.Cut(p, " ")
		out = append(out, fmt.Sprintf(`{"id":%q,"title":"Panel %s","grid":{"x":0,"y":%d,"w":6,"h":4},"query":{"lang":"promql","text":%q},"vis":{"kind":"line"}}`, id, id, 4*i, q))
	}
	return []byte(`{"title":"` + title + `","sections":[],"panels":[` + strings.Join(out, ",") + `]}`)
}

// itest:board-restore-links.
func TestBoardRestoreLinks(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newAreaEnv(t, c)
			ctx, rc := linkCtx(t), e.user
			const q = "rate(x[5m])"
			b, err := e.boards.CreateBoard(ctx, rc, panelsSpec("v1", "same "+q, "differs rate(x[1m])"))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := e.boards.SaveBoard(ctx, rc, b.UID, 1, panelsSpec("v2", "same "+q, "differs "+q, "lost "+q, "secret "+q), ""); err != nil {
				t.Fatal(err)
			}
			uids := map[string]string{}
			for _, panel := range []string{"same", "differs", "lost", "secret"} {
				raw := bytes.ReplaceAll(ruleOn(t, "Rule "+panel, b.UID), []byte(`"p-1"`), []byte(`"`+panel+`"`))
				if panel == "secret" {
					raw = bytes.ReplaceAll(raw, []byte(`"payments"`), []byte(`"secret"`))
				}
				r, err := e.rules.CreateRule(ctx, rc, raw)
				if err != nil {
					t.Fatal(err)
				}
				uids[panel] = r.UID
			}
			// A deleted rule is no rule that loses anything.
			dead, err := e.rules.CreateRule(ctx, rc, bytes.ReplaceAll(ruleOn(t, "Rule dead", b.UID), []byte(`"p-1"`), []byte(`"lost"`)))
			if err == nil {
				err = e.rules.DeleteRule(ctx, rc, dead.UID, 1)
			}
			if err != nil {
				t.Fatal(err)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE uid = $1", uids["differs"])
			for i, state := range []string{"pending", "firing", "nodata"} {
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since, fencing, eval_state, history_since)
					SELECT org_id, id, decode(lpad($2::text, 16, '0'), 'hex'), '{}', '{}', $3, now(), 1, '{}', now() FROM alert_rules WHERE uid = $1`, uids["lost"], fmt.Sprint(i), state)
			}
			states := func() string {
				return fmt.Sprint(e.state(t, uids["same"], b.UID), " ", e.state(t, uids["differs"], b.UID), " ", e.state(t, uids["lost"], b.UID), " ", e.state(t, uids["secret"], b.UID))
			}
			if got := states(); got != "inSync@2 inSync@2 inSync@2 inSync@2" {
				t.Fatalf("before: %s", got)
			}
			rows := e.ruleRows(t)
			svc := boards.NewWith(e.app, nil, boards.Options{Authz: oneTeam{team: "payments"}})
			p, err := svc.PreviewBoardRestore(ctx, rc, b.UID, 1)
			if err != nil {
				t.Fatal(err)
			}
			if got, want := fmt.Sprintf("%+v %v", p.Rules, p.RulesHidden), fmt.Sprintf("[{UID:%s Title:Rule differs State:paused Panel:differs PanelTitle:Panel differs After:drifted Reason:} {UID:%s Title:Rule lost State:firing Panel:lost PanelTitle:Panel lost After:unlinked Reason:panelRemoved}] true", uids["differs"], uids["lost"]); got != want {
				t.Errorf("the preview:\n got %s\nwant %s", got, want)
			}
			if p, err := svc.PreviewBoardRestore(ctx, rc, b.UID, 2); err != nil || p.Rules != nil || p.RulesHidden {
				t.Errorf("the preview of the live version: %+v, %v", p, err)
			}
			if _, err := svc.RestoreBoardVersion(ctx, rc, b.UID, 1, 2, core.BoardRestore{}); err != nil {
				t.Fatal(err)
			}
			if got := states(); got != "inSync@3 drifted@3 unlinked·panelRemoved@3 unlinked·panelRemoved@3" {
				t.Errorf("after the restore: %s", got)
			}
			// Undo links them again, and says nothing of rules before.
			if p, err := svc.PreviewBoardRestore(ctx, rc, b.UID, 2); err != nil || p.Rules != nil || p.RulesHidden {
				t.Errorf("the preview of Undo: %+v, %v", p, err)
			}
			if _, err := svc.RestoreBoardVersion(ctx, rc, b.UID, 2, 3, core.BoardRestore{}); err != nil {
				t.Fatal(err)
			}
			if got := states(); got != "inSync@4 inSync@4 inSync@4 inSync@4" {
				t.Errorf("after Undo: %s", got)
			}
			if e.ruleRows(t) != rows {
				t.Error("a restore changed a rule")
			}
		})
	}
}

// itest:board-undelete-links (T16-033): a board that comes back has its own links again, and never those of another board that had its uid.
func TestBoardUndeleteLinks(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newAreaEnv(t, c)
			ctx, rc := linkCtx(t), e.user
			create := func(title, uid string) {
				t.Helper()
				if _, err := e.boards.CreateBoardAs(ctx, rc, boardSpec(t, title, "rate(x[5m])"), core.RootFolder, uid); err != nil {
					t.Fatal(err)
				}
			}
			remove := func(uid string) {
				t.Helper()
				b, err := e.boards.GetBoard(ctx, rc, uid)
				if err == nil {
					err = e.boards.DeleteBoard(ctx, rc, uid, b.ETag)
				}
				if err != nil {
					t.Fatal(err)
				}
			}
			bring := func(uid string) {
				t.Helper()
				if r, err := e.boards.ReturnBoard(ctx, rc, uid, core.BoardReturn{}); err != nil || !r.Changed {
					t.Fatalf("bring back %s: %+v, %v", uid, r, err)
				}
			}
			want := func(when, uid string, states map[string]string) {
				t.Helper()
				for rule, state := range states {
					if got := e.state(t, rule, uid); got != state {
						t.Errorf("%s: %s, want %s", when, got, state)
					}
				}
			}
			const gone = "unlinked·boardDeleted@1"

			// Deleted and brought back, with a rule saved in between and one that was made then.
			create("One", "shop")
			rows := ""
			a := e.rule(t, "a", "shop")
			remove("shop")
			want("deleted", "shop", map[string]string{a: gone})
			r, err := e.rules.GetRule(ctx, rc, a)
			if err != nil {
				t.Fatal(err)
			}
			var s rulespec.Rule
			if err := json.Unmarshal(r.Spec, &s); err != nil {
				t.Fatal(err)
			}
			s.Title = "a saved"
			raw, err := json.Marshal(s)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := e.rules.SaveRule(ctx, rc, a, 1, raw); err != nil {
				t.Fatal(err)
			}
			late := e.rule(t, "late", "shop")
			rows = e.ruleRows(t)
			bring("shop")
			want("brought back", "shop", map[string]string{a: "inSync@1", late: "inSync@1"})
			if e.ruleRows(t) != rows {
				t.Error("the return changed a rule")
			}

			// The uid goes to a second board, which has a rule of its own; it is deleted and comes back. Then the first, under another uid.
			remove("shop")
			create("Two", "shop")
			b := e.rule(t, "b", "shop")
			remove("shop")
			bring("shop")
			want("the second board back", "shop", map[string]string{a: gone, late: gone, b: "inSync@1"})
			one := storetest.QueryString(t, e.tdb.SuperURL, "SELECT uid FROM boards WHERE title = 'One'")
			bring(one)
			want("the first board back under another uid", "shop", map[string]string{a: gone, late: gone, b: "inSync@1"})
			if n, err := e.sweep(ctx); err != nil || n != 0 {
				t.Errorf("the sweeper finds %d boards, %v", n, err)
			}

			// Marked by a server that doesn't say for which board: with a uid that only one board had they are its links.
			create("Three", "alone")
			d := e.rule(t, "d", "alone")
			remove("alone")
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rule_links SET board_gone_id = NULL")
			bring("alone")
			want("marked without a board", "alone", map[string]string{d: "inSync@1"})
			// The uid that two boards had: nobody knows, so none binds.
			remove("shop")
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rule_links SET board_gone_id = NULL")
			bring("shop")
			want("marked without a board, of two", "shop", map[string]string{a: gone, late: gone, b: gone})
		})
	}
}
