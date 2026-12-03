//go:build itest

package main

import (
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestSchema13OldBinary (T11-012, #601): this release serves schema 13 and is rolled back to the
// previous one, which serves schema 13 too; its writes reach the dispatcher through the
// triggers: saving notify:false bumps the rule's notify_revision, and creating and deleting the
// default contact point bumps the organisation's route revision.
func TestSchema13OldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= 13 {
		t.Skip("the dispatcher's schema needs a previous release before migration 13")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			cfg, env := dbConfig(t, db, seedYAML)
			n := startServe(t, cfg, env)
			n.waitReady(t)
			n.stop(t)

			kek, _ := kekFile(t, t.TempDir(), "kek")
			old := startOldWith(t, bin, db, "kek:\n  provider: file\n  key_ref: file:"+kek+"\n")
			spec := func(notify bool) []byte {
				n := "true"
				if !notify {
					n = "false"
				}
				return []byte(`{"spec":{"title":"Old","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],
					"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2","notify":` + n + `}}`)
			}
			code, h, b := doAt(t, old, "POST", "/api/dash/v1/alerting/rules", spec(true))
			if code != 201 {
				t.Fatalf("old create rule = %d %s", code, b)
			}
			uid := obj(t, b)["uid"].(string)
			if code, _, b := doAt(t, old, "PUT", "/api/dash/v1/alerting/rules/"+uid, spec(false), "If-Match", h.Get("ETag")); code != 200 {
				t.Fatalf("old save rule = %d %s", code, b)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT notify_revision FROM alert_rules WHERE uid = $1", uid); n != 1 {
				t.Errorf("notify_revision %d after the old binary saved notify:false, want 1", n)
			}
			cp := []byte(`{"uid":"cp-a","name":"cp-a","isDefault":true,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"https://hooks.example.test/a"}}}]}`)
			code, h, b = doAt(t, old, "POST", "/api/dash/v1/alerting/contact-points", cp)
			if code != 201 {
				t.Fatalf("old create contact point = %d %s", code, b)
			}
			rev := storetest.QueryInt(t, db.SuperURL, "SELECT revision FROM notify_route_state")
			if rev < 1 {
				t.Errorf("route revision %d after the old binary created a default, want ≥ 1", rev)
			}
			if code, _, b := doAt(t, old, "DELETE", "/api/dash/v1/alerting/contact-points/cp-a", nil, "If-Match", h.Get("ETag")); code != 204 {
				t.Fatalf("old delete contact point = %d %s", code, b)
			}
			if got := storetest.QueryInt(t, db.SuperURL, "SELECT revision FROM notify_route_state"); got != rev+1 {
				t.Errorf("route revision %d after the old binary deleted the default, want %d", got, rev+1)
			}
		})
	}
}
