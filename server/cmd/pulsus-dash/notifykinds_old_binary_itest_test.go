//go:build itest

package main

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// notifyKindsMigration is the schema version that added the jobs' integration kind (#574).
const notifyKindsMigration = 16

// TestNotifyKindsOldBinary (T11-012, T11-014, #574): the previous release (schema 15) runs on
// schema 16 during a roll. Its contact-point API still refuses the new kinds; a job it enqueues
// (without integration_kind) reads the constant default webhook and its worker delivers it.
func TestNotifyKindsOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= notifyKindsMigration {
		t.Skip("the integration kind column needs a previous release before migration 16")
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
			old := startOldServerWith(t, bin, db, "  admin_listen: \"\"\n", "kek:\n  provider: file\n  key_ref: file:"+kek+"\n"+
				"egress:\n  allow_http: true\n  exceptions: [{org: "+org+", cidr: 127.0.0.0/8}]\n")
			slackCP := []byte(`{"uid":"cp-s","name":"cp-s","integrations":[{"uid":"chat","kind":"slack","settings":{"url":{"value":"https://hooks.example.test/x"}}}]}`)
			if code, _, b := doAt(t, old, "POST", "/api/dash/v1/alerting/contact-points", slackCP); code != 422 {
				t.Errorf("old create of a Slack contact point = %d %s, want 422", code, b)
			}
			cp := []byte(`{"uid":"cp-k","name":"cp-k","delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + rc.URL + `/hook"}}}]}`)
			if code, _, b := doAt(t, old, "POST", "/api/dash/v1/alerting/contact-points", cp); code != 201 {
				t.Fatalf("old create contact point = %d %s", code, b)
			}
			cpID := uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM contact_points WHERE uid = 'cp-k'"))
			// A schema-15 writer's job: no integration_kind.
			id := uuid.New()
			storetest.Exec(t, db.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, kind,
				due_at, max_attempts, timeout_ms, expires_at, fencing, payload)
				VALUES ($1::uuid, $2, sha256(convert_to($4::text, 'UTF8')), $3, 'hook', 0, 'notification', now(), 3, 5000, now() + interval '1 hour', 1,
				'{"v":1,"groupKey":"g","status":"firing","routeId":"r","reason":"first","routePath":["r"],"groupLabels":{},"commonLabels":{},"commonAnnotations":{},"alerts":[]}'::jsonb)`,
				org, id, cpID, id.String())
			if k := storetest.QueryString(t, db.SuperURL, "SELECT integration_kind FROM delivery_jobs WHERE id = $1", id); k != "webhook" {
				t.Errorf("an old writer's job reads integration_kind %q, want webhook", k)
			}
			rc.Wait(t, 1, 60*time.Second)
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			for ctx.Err() == nil && storetest.QueryString(t, db.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", id) == "pending" {
				time.Sleep(100 * time.Millisecond)
			}
			if st := storetest.QueryString(t, db.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", id); st != "delivered" {
				t.Errorf("the old worker's job is %s, want delivered", st)
			}
		})
	}
}
