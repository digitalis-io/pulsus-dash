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

func promPanel(id, query string) string {
	return fmt.Sprintf(`{"id":%q,"title":"P","grid":{"x":0,"y":0,"w":6,"h":4},%s,"vis":{"kind":"line"}}`, id, query)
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
			add(me, core.RootFolder, promBoard("A", promPanel("p1", `"query":{"lang":"promql","text":"once"}`)+","+
				promPanel("p2", `"queries":[{"ref":"A","lang":"promql","text":"in_ref"},{"ref":"B","lang":"logql","text":"{a=\"logs\"}"}]`),
				`{"name":"v","label":"V","kind":"query","query":{"lang":"promql","text":"label_values(y)"}}`))
			add(me, core.RootFolder, promBoard("B", "", ""))
			gone := add(me, core.RootFolder, promBoard("C", promPanel("p1", `"query":{"lang":"promql","text":"deleted"}`), ""))
			if err := e.svc.DeleteBoard(ctx, me, gone.UID, gone.ETag); err != nil {
				t.Fatal(err)
			}
			mine := add(me, core.PersonalFolder, promBoard("Mine", promPanel("p1", `"query":{"lang":"promql","text":"private"}`), ""))
			edited := add(me, core.RootFolder, promBoard("D", promPanel("p1", `"query":{"lang":"promql","text":"old_version"}`), ""))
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
			check(e.org, "[{in_section 3} {in_ref 1} {label_values(y) 1} {once 1}]")
			check(e.newOrg(t, "org-b"), "[]")
			if err := e.svc.MoveBoard(ctx, me, mine.UID, core.BoardMove{Folder: core.RootFolder, Confirm: true}); err != nil {
				t.Fatal(err)
			}
			check(e.org, "[{in_section 4} {in_ref 1} {label_values(y) 1} {once 1} {private 1}]")
		})
	}
}
