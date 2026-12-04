//go:build itest

package main

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// templatesMigration is the schema version that added notification templates (#573).
const templatesMigration = 15

// TestTemplatesOldBinary (T11-012, #573): the previous release (schema 14) runs on schema 15
// with a contact point whose templates are set: it ignores the new columns and delivers a
// firing notification, its body without title or message, and its job and rows leave
// template_fallback NULL. A body a schema-15 worker stored with a fallback, sent by the old
// worker, keeps the flag on its attempt row.
func TestTemplatesOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= templatesMigration {
		t.Skip("the templates columns need a previous release before migration 15")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			rc := notifytest.NewReceiver(t)
			kek, _ := kekFile(t, t.TempDir(), "kek")
			// The admin listener (#631) is off: its default port may be taken on the host; a
			// previous release without it is before this gate's merge base.
			old := startOldServerWith(t, bin, db, "  admin_listen: \"\"\n", "kek:\n  provider: file\n  key_ref: file:"+kek+"\n"+
				"egress:\n  allow_http: true\n  exceptions: [{org: "+org+", cidr: 127.0.0.0/8}]\n")
			cp := []byte(`{"uid":"cp-t","name":"cp-t","delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + rc.URL + `/hook"}}}]}`)
			if code, _, b := doAt(t, old, "POST", "/api/dash/v1/alerting/contact-points", cp); code != 201 {
				t.Fatalf("old create contact point = %d %s", code, b)
			}
			storetest.Exec(t, db.SuperURL, `UPDATE contact_points SET templates = '{"title":"{{ .Status }} from the new release"}' WHERE uid = 'cp-t'`)
			cpID := uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM contact_points WHERE uid = 'cp-t'"))
			app, err := store.Open(itestCtx(t), db.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			id, _ := notifytest.Enqueue(t, app, core.OrgID(uuid.MustParse(org)), cpID, notifytest.Job{Notification: notifytest.Fixture(1)})
			rc.Wait(t, 1, 60*time.Second)
			// A body a schema-15 worker rendered with a fallback, sent by the old worker: the job is
			// inserted in one statement with its frozen body and flag, so it is never claimable
			// without them.
			frozen := `{"version":"4","status":"firing","title":"t","message":"m"}`
			rendered := storetest.QueryString(t, db.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id,
				integration_uid, integration_idx, kind, due_at, max_attempts, timeout_ms, expires_at, fencing, payload, body, body_hash,
				template_fallback)
				SELECT org_id, gen_random_uuid(), sha256(idem_key), contact_point_id, integration_uid, integration_idx, kind, now(),
				  max_attempts, timeout_ms, now() + interval '1 hour', fencing, payload, convert_to($2, 'UTF8'), sha256(convert_to($2, 'UTF8')),
				  'steps'
				FROM delivery_jobs WHERE id = $1 RETURNING id::text`, id, frozen)
			ps := rc.Wait(t, 2, 60*time.Second)
			if string(ps[1].Body) != frozen {
				t.Errorf("the old worker sent %s, want the frozen body %s", ps[1].Body, frozen)
			}
			var body map[string]any
			if err := json.Unmarshal(ps[0].Body, &body); err != nil || body["status"] != "firing" {
				t.Fatalf("old POST %s (%v), want a firing notification", ps[0].Body, err)
			}
			if _, ok := body["title"]; ok {
				t.Errorf("the previous release wrote a title: %s", ps[0].Body)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			for ctx.Err() == nil && storetest.QueryString(t, db.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", id) == "pending" {
				time.Sleep(100 * time.Millisecond)
			}
			if n := storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM delivery_jobs j WHERE j.id = $1 AND j.status = 'delivered'
				AND j.template_fallback IS NULL AND NOT EXISTS (SELECT 1 FROM notification_deliveries d WHERE d.job_id = j.id AND d.template_fallback IS NOT NULL)`, id); n != 1 {
				t.Errorf("the job is not delivered with NULL template_fallback on it and its rows")
			}
			for ctx.Err() == nil && storetest.QueryString(t, db.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", rendered) == "pending" {
				time.Sleep(100 * time.Millisecond)
			}
			if n := storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM notification_deliveries WHERE job_id = $1 AND attempt >= 1
				AND template_fallback = 'steps'`, rendered); n < 1 {
				t.Errorf("the old worker's attempt row of a fallback body lost the flag")
			}
		})
	}
}
