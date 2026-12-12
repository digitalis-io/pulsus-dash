//go:build itest

package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// linkCheckedMigration is the schema version that added the link rows' checked head (#579).
const linkCheckedMigration = 26

// itest:rule-links-old-binary (TestRuleLinksOldBinary, plan #579 §5): the previous release (N−1,
// before migration 26) serves beside this one on a database at schema 26. It starts; its rule
// list, its create and PUT of a rule with a link and its board save succeed; the link rows it
// writes carry no checked head (NULL), and this release's sweeper computes them in one pass.
func TestRuleLinksOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= linkCheckedMigration {
		t.Skip("the link rows' checked head needs a previous release before migration 26")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			old := startOldWith(t, bin, db, "alerting:\n  delivery:\n    enabled: false\n")
			board := []byte(`{"spec":{"title":"Old","sections":[],"panels":[{"id":"p-1","title":"Rate","grid":{"x":0,"y":0,"w":6,"h":8},
				"query":{"lang":"promql","text":"rate(x[5m])"},"vis":{"kind":"line"}}]}}`)
			code, _, b := doAt(t, old, "POST", boardsURL, board)
			if code != 201 {
				t.Fatalf("the previous release's board create: %d %s", code, b)
			}
			var created struct {
				UID string `json:"uid"`
			}
			if err := json.Unmarshal(b, &created); err != nil || created.UID == "" {
				t.Fatalf("board answer %s: %v", b, err)
			}
			hash, err := alertlinks.QueryHash([]alertlinks.Query{{Ref: "A", Lang: "promql", Text: "rate(x[5m])"}}, []string{"A"})
			if err != nil {
				t.Fatal(err)
			}
			rule := func(title string) []byte {
				return []byte(`{"spec":{"title":"` + title + `","ownerTeam":"sre","kind":"threshold",
					"queries":[{"ref":"A","lang":"promql","text":"rate(x[5m])"}],
					"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2",
					"links":[{"board":"` + created.UID + `","panel":"p-1","refs":["A"],"origin":true,"source":{"boardVersion":1,"queryHash":"` + hash + `"}}]}}`)
			}
			code, hdr, b := doAt(t, old, "POST", "/api/dash/v1/alerting/rules", rule("Old linked"))
			if code != 201 {
				t.Fatalf("the previous release's rule create: %d %s", code, b)
			}
			var r struct {
				UID string `json:"uid"`
			}
			if err := json.Unmarshal(b, &r); err != nil || r.UID == "" {
				t.Fatalf("rule answer %s: %v", b, err)
			}
			if code, _, b := doAt(t, old, "PUT", "/api/dash/v1/alerting/rules/"+r.UID, rule("Old linked, renamed"), "If-Match", hdr.Get("ETag")); code != 200 {
				t.Fatalf("the previous release's rule PUT: %d %s", code, b)
			}
			saved := strings.Replace(string(board), "rate(x[5m])", "rate(x[1m])", 1)
			if code, _, b := doAt(t, old, "PUT", boardsURL+"/"+created.UID, []byte(saved), "If-Match", `"1"`); code != 200 {
				t.Fatalf("the previous release's board save: %d %s", code, b)
			}
			if code, _, b := doAt(t, old, "GET", "/api/dash/v1/alerting/rules", nil); code != 200 || !strings.Contains(string(b), r.UID) {
				t.Fatalf("the previous release's rule list: %d %s", code, b)
			}
			row := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT link_state || '/' || coalesce(drift, '') || '/' || coalesce(checked_board_version::text, 'NULL') || '/' ||
					coalesce(checked_board_deleted::text, 'NULL') FROM alert_rule_links WHERE board_uid = $1`, created.UID)
			}
			if got := row(); got != "unverified//NULL/NULL" {
				t.Fatalf("the previous release's row %s, want unverified//NULL/NULL", got)
			}
			app, err := store.Open(itestCtx(t), db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
			defer cancel()
			if n, err := linkstate.NewSweeper(app, nil, linkstate.SweepOptions{Budget: 500}).Pass(ctx); err != nil || n != 1 {
				t.Errorf("sweep: %d boards, %v; want 1", n, err)
			}
			if got := row(); got != "drifted/panel/2/false" {
				t.Errorf("swept row %s, want drifted/panel/2/false", got)
			}
		})
	}
}
