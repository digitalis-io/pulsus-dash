//go:build itest

package boards

import (
	"fmt"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func promBoard(title, panels, variables string) []byte {
	return []byte(fmt.Sprintf(`{"title":%q,"panels":[%s],"sections":[{"id":"s1","title":"S","collapsed":false,"panels":[%s]}],"variables":[%s]}`,
		title, panels, `{"id":"p9","title":"P","grid":{"x":0,"y":0,"w":6,"h":4},"query":{"lang":"promql","text":"in_section"},"vis":{"kind":"line"}}`, variables))
}

// promPanel is the panel p0 or p6, at that column.
func promPanel(x int, query string) string {
	return fmt.Sprintf(`{"id":"p%d","title":"P","grid":{"x":%d,"y":0,"w":6,"h":4},%s,"vis":{"kind":"line"}}`, x, x, query)
}

// itest:prom-start-private (T07-036): the queries that order the lists are those of live shared boards of the
// organisation, whoever asks; nothing of a Personal board is among them.
func TestSharedPromQueries(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, me := itestCtx(t), e.someone()
			add := func(rc *core.RequestCtx, folder string, spec []byte) core.Board {
				t.Helper()
				b, err := e.svc.CreateBoardIn(ctx, rc, spec, folder)
				if err != nil {
					t.Fatal(err)
				}
				return b
			}
			add(me, core.RootFolder, promBoard("A", promPanel(0, `"query":{"lang":"promql","text":"once"}`)+","+
				promPanel(6, `"queries":[{"ref":"A","lang":"promql","text":"in_ref"},{"ref":"B","lang":"promql","text":"in_ref"}]`),
				`{"name":"v","label":"V","kind":"query","query":{"lang":"promql","text":"label_values(y)"},"multi":false,"includeAll":false,"sort":"alphaAsc","refresh":"load"}`))
			add(me, core.RootFolder, promBoard("B", promPanel(0, `"query":{"lang":"logql","text":"{a=\"logs\"}"}`), ""))
			gone := add(me, core.RootFolder, promBoard("C", promPanel(0, `"query":{"lang":"promql","text":"deleted"}`), ""))
			if err := e.svc.DeleteBoard(ctx, me, gone.UID, gone.ETag); err != nil {
				t.Fatal(err)
			}
			mine := add(me, core.PersonalFolder, promBoard("Mine", promPanel(0, `"query":{"lang":"promql","text":"private"}`), ""))
			edited := add(me, core.RootFolder, promBoard("D", promPanel(0, `"query":{"lang":"promql","text":"old_version"}`), ""))
			if _, err := e.svc.SaveBoard(ctx, me, edited.UID, edited.ETag, promBoard("D", "", ""), ""); err != nil {
				t.Fatal(err)
			}
			check := func(org core.OrgID, want string) {
				t.Helper()
				qs, err := e.svc.SharedPromQueries(ctx, org)
				if got := fmt.Sprint(qs); err != nil || got != want {
					t.Errorf("%v %s\nwant %s", err, got, want)
				}
			}
			check(e.org, "[{in_section 3} {in_ref 2} {label_values(y) 1} {once 1}]")
			check(e.newOrg(t, "org-b"), "[]")
			if qs, err := e.svc.SharedLogQueries(ctx, e.org); err != nil || fmt.Sprint(qs) != `[{{a="logs"} 1}]` {
				t.Errorf("LogQL: %v %v", err, qs)
			}
			if err := e.svc.MoveBoard(ctx, me, mine.UID, core.BoardMove{Folder: core.RootFolder, Confirm: true}); err != nil {
				t.Fatal(err)
			}
			check(e.org, "[{in_section 4} {in_ref 2} {label_values(y) 1} {once 1} {private 1}]")
		})
	}
}
