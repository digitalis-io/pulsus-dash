//go:build itest

package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/ruleyaml"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// ruleEpochMigration is the schema version that added alert_rules.eval_epoch (#682).
const ruleEpochMigration = 28

// TestRuleEpochOldBinary (#682): the previous release (N−1, before migration 28) serves beside this
// one on a database at schema 28. Its rule create, pause and delete work and leave eval_epoch at
// its default 0; this release restores the deleted rule by import (epoch 1, paused), and the
// previous release reads and lists the restored rule.
func TestRuleEpochOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= ruleEpochMigration {
		t.Skip("the evaluation epoch needs a previous release before migration 28")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			old := startOldWith(t, bin, db, "alerting:\n  delivery:\n    enabled: false\n")
			spec := `{"title":"Old rule","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],` +
				`"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2"}`
			code, hdr, b := doAt(t, old, "POST", "/api/dash/v1/alerting/rules", []byte(`{"spec":`+spec+`}`))
			if code != 201 {
				t.Fatalf("the previous release's rule create: %d %s", code, b)
			}
			var r struct {
				UID string `json:"uid"`
			}
			if err := json.Unmarshal(b, &r); err != nil || r.UID == "" {
				t.Fatalf("rule answer %s: %v", b, err)
			}
			code, hdr, b = doAt(t, old, "POST", "/api/dash/v1/alerting/rules/"+r.UID+"/pause", nil, "If-Match", hdr.Get("ETag"))
			if code != 200 {
				t.Fatalf("the previous release's pause: %d %s", code, b)
			}
			if code, _, b := doAt(t, old, "DELETE", "/api/dash/v1/alerting/rules/"+r.UID, nil, "If-Match", hdr.Get("ETag")); code != 204 {
				t.Fatalf("the previous release's delete: %d %s", code, b)
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT eval_epoch::text FROM alert_rules WHERE uid = $1", r.UID); got != "0" {
				t.Fatalf("eval_epoch after the previous release's writes %s, want 0", got)
			}
			app, err := store.Open(itestCtx(t), db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			org := core.OrgID(uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT org_id::text FROM alert_rules WHERE uid = $1", r.UID)))
			rc := &core.RequestCtx{Org: org, Actor: core.LocalActor(), RequestID: "itest-old-epoch", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
			body, err := ruleyaml.Document(ruleyaml.Doc{UID: r.UID, Folder: "root", Spec: []byte(spec)})
			if err != nil {
				t.Fatal(err)
			}
			svc := rules.New(app, nil)
			dry, err := svc.ImportRules(itestCtx(t), rc, body, core.RuleImportRequest{DryRun: true})
			if err != nil || len(dry.Items) != 1 || dry.Items[0].Action != core.ImportRestore {
				t.Fatalf("dry run: %+v %v", dry, err)
			}
			if _, err := svc.ImportRules(itestCtx(t), rc, body, core.RuleImportRequest{Digest: dry.Digest}); err != nil {
				t.Fatalf("restore: %v", err)
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT eval_epoch || '/' || paused FROM alert_rules WHERE uid = $1", r.UID); got != "1/true" {
				t.Fatalf("after the restore %s, want 1/true", got)
			}
			if code, _, b := doAt(t, old, "GET", "/api/dash/v1/alerting/rules/"+r.UID, nil); code != 200 || !strings.Contains(string(b), `"paused":true`) {
				t.Errorf("the previous release's read of the restored rule: %d %s", code, b)
			}
			if code, _, b := doAt(t, old, "GET", "/api/dash/v1/alerting/rules", nil); code != 200 || !strings.Contains(string(b), r.UID) {
				t.Errorf("the previous release's rule list: %d %s", code, b)
			}
		})
	}
}
