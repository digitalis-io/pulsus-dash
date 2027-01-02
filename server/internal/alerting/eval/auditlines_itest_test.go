//go:build itest

package eval_test

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:audit-lines-rules (ENT-019): the file with the two rules is imported as it stands, and both look at lines of the audit log among the server's others. A deleted board fires once for each board and person, with both
// names, and ends; refused sign-ins fire above 20 in 5 minutes, all servers together, and 20 don't.
func TestAuditLinesRules(t *testing.T) {
	file, err := os.ReadFile("../../../../docs/operations/audit-lines-rules.yaml")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			rep, err := e.svc.ImportRules(itestCtx(t), e.rc(), file, core.RuleImportRequest{DryRun: true})
			if err != nil || !rep.Committable || len(rep.Items) != 2 {
				t.Fatalf("the dry run: %+v %v", rep, err)
			}
			if _, err := e.svc.ImportRules(itestCtx(t), e.rc(), file, core.RuleImportRequest{Digest: rep.Digest}); err != nil {
				t.Fatal(err)
			}
			rule := func(uid string) uuid.UUID {
				t.Helper()
				if _, err := e.svc.SetPaused(itestCtx(t), e.rc(), uid, 1, core.PauseOff); err != nil {
					t.Fatalf("resume %s: %v", uid, err)
				}
				return uuid.MustParse(e.super.String("SELECT id::text FROM alert_rules WHERE uid = $1", uid))
			}
			deleted, refused := rule("audit-board-deleted"), rule("audit-refused-sign-ins")

			src := &pulsusfake.Logs{}
			n := 0
			write := func(at time.Time, fields string) {
				t.Helper()
				n++
				line := fmt.Sprintf(`{"time":%q,"level":"INFO",%s,"id":"%d","hash":"%064x"}`, at.UTC().Format(time.RFC3339Nano), fields, at.UnixMicro(), n)
				if !json.Valid([]byte(line)) {
					t.Fatalf("no JSON: %s", line)
				}
				src.Add(pulsusfake.LogLine{At: at, Service: "pulsus-dash", Body: line})
			}
			tick := func(id uuid.UUID, k int) time.Time {
				return newest(id, queryIv, base).Add(time.Duration(k) * queryIv)
			}
			gone := func(who, board, owner string) string {
				return fmt.Sprintf(`"who":%q,"text":"Deleted the board %s","owner":%q,"msg":"audit","action":"board.delete","change":"delete","who_kind":"user","kind":"board","name":%q,"resource":"b"`, who, board, owner, board)
			}
			no := func(count int) string {
				return fmt.Sprintf(`"text":"%d sign-ins were refused","msg":"audit","action":"sign_in.refused","change":"access","who_kind":"nobody","values":{"count":%d},"count":%d`, count, count, count)
			}
			d, r := tick(deleted, 1).Add(-10*time.Second), tick(refused, 1).Add(-10*time.Second)
			write(d, gone("Ada", "Checkout", ""))
			write(d.Add(time.Second), gone("Ada", "Checkout", ""))
			write(d.Add(2*time.Second), gone("Ben", "Kitchen", "Ben"))
			write(d.Add(3*time.Second), strings.Replace(gone("Cleo", "Cellar", ""), "board.delete", "board.update", 1))
			write(r, no(12))
			write(r.Add(time.Second), no(8))                                                                    // another server; 20 together
			write(r.Add(2*queryIv), no(1))                                                                      // at tick 3: 21
			write(r.Add(2*queryIv+time.Second), `"who":"Ada","msg":"audit","action":"token.create","count":50`) // no sign-in
			write(r.Add(2*queryIv+2*time.Second), `"msg":"other","action":"sign_in.refused","count":50`)        // another line of the server
			src.Add(pulsusfake.LogLine{At: d, Service: "pulsus-dash", Body: "no JSON"})
			node, _, _ := e.startPDB(t, src)
			e.drive(node, []uuid.UUID{deleted, refused}, 0, 8)

			of := func(id uuid.UUID) (out []string) {
				for _, x := range e.transitions(t, id, tick(id, 0)) {
					out = append(out, fmt.Sprintf("%d %v %s", x.Tick, x.Labels, x.To))
				}
				slices.Sort(out)
				return out
			}
			if got, want := of(deleted), []string{"1 map[name:Checkout who:Ada] firing", "1 map[name:Kitchen who:Ben] firing", "6 map[name:Checkout who:Ada] resolved", "6 map[name:Kitchen who:Ben] resolved"}; !slices.Equal(got, want) {
				t.Errorf("deleted boards:\n%q, want\n%q", got, want)
			}
			if got, want := of(refused), []string{"3 map[] firing", "6 map[] resolved"}; !slices.Equal(got, want) {
				t.Errorf("refused sign-ins:\n%q, want\n%q", got, want)
			}
			if s := e.lastStatus(deleted) + e.lastStatus(refused); s != "noLinesok" {
				t.Errorf("the last evaluations: %s", s)
			}
		})
	}
}
