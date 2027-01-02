//go:build itest

package main

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/watchdog"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// auditCopyMigration is the schema version that added the cursor of the audit log's copy (ENT-019).
const auditCopyMigration = 60

// itest:audit-copy-old-binary (T11-012): a server of the release before works on at schema 60, and what it writes into the log is copied by this one beside it.
func TestAuditCopyOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= auditCopyMigration {
		t.Skip("needs a previous release before migration 60")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			src := &pulsusfake.Logs{}
			srv := httptest.NewServer(src)
			defer srv.Close()
			db, cfg, env := migratedDB(t, c, "audit_copy:\n  enabled: true\n  tenant: \"\"\n  url: "+srv.URL+"\n")
			old, stop := startOldStoppable(t, bin, db, "alerting:\n  delivery:\n    enabled: false\n")
			defer stop()
			s := startServe(t, cfg, env)
			s.waitReady(t)
			waitUntil(t, 10*time.Second, "the copy's start", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_export_cursors") == 1
			})
			for i, addr := range []string{old, s.addr, old} {
				if code, _, b := doAt(t, addr, "POST", api+"/folders", []byte(`{"title":"Folder `+string(rune('a'+i))+`","parent":"root"}`)); code != 201 {
					t.Fatalf("a change: %d %s", code, b)
				}
			}
			waitUntil(t, 20*time.Second, "three lines", func() bool { return len(src.Lines()) == 3 })
			for i, l := range src.Lines() {
				if !strings.Contains(l.Body, `"name":"Folder `+string(rune('a'+i))+`"`) || l.Resource["service.name"] != "pulsus-dash-audit" {
					t.Errorf("line %d: %s", i, l.Body)
				}
			}
			s.stop(t)
		})
	}
}

// itest:audit-copy-behind-old-binary (T11-012): a server of the release before lives with a warning of the kind that it doesn't know. Its worker sends it, its status has it, and its watchdog completes its
// visits; it finds nothing of that kind, so it ends the warning, and this release's raises it anew.
func TestAuditCopyBehindOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= auditCopyMigration {
		t.Skip("needs a previous release before migration 60")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			rc := notifytest.NewReceiver(t)
			kek, _ := kekFile(t, t.TempDir(), "kek")
			old, _ := startOldStoppable(t, bin, db, "kek:\n  provider: file\n  key_ref: file:"+kek+"\negress:\n  allow_http: true\n  exceptions: [{org: "+org+", cidr: 127.0.0.0/8}]\n")
			if code, _, b := doAt(t, old, "POST", api+"/alerting/contact-points", []byte(`{"uid":"fb","name":"Fallback","isFallback":true,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"`+rc.URL+`/fb"}}}]}`)); code != 201 {
				t.Fatalf("the fallback: %d %s", code, b)
			}
			storetest.Exec(t, db.SuperURL, "INSERT INTO audit_export_cursors (org_id, sink, last_at, from_at, failing_since) VALUES ($1, 'pulsusdb', '-infinity', '-infinity', now() - interval '2 hours')", org)
			app, err := store.Open(itestCtx(t), db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			w, err := watchdog.New(watchdog.Options{DB: app, Bootstrap: core.OrgID(uuid.MustParse(org)), DeliveryEnabled: true, AuditCopy: true, AuditCopyStands: time.Nanosecond, MinRevisit: time.Nanosecond, Registerer: prometheus.NewRegistry()})
			if err != nil {
				t.Fatal(err)
			}
			ours := func(want string) {
				t.Helper()
				if err := w.Pass(itestCtx(t)); err != nil {
					t.Fatal(err)
				}
				if got := storetest.QueryString(t, db.SuperURL, "SELECT coalesce(string_agg(episode || ' ' || state, ', ' ORDER BY episode), '') FROM pipeline_alerts WHERE kind = 'audit_copy_behind'"); got != want {
					t.Errorf("the warning is %q, want %q", got, want)
				}
			}
			ours("") // the first look
			ours("1 firing")
			at := storetest.QueryString(t, db.SuperURL, "SELECT checked_at::text FROM pipeline_notify_state")
			if p := rc.Wait(t, 1, 60*time.Second)[0]; !strings.Contains(string(p.Body), `"pulsus_meta":"audit_copy_behind"`) {
				t.Errorf("the old server sent %s", p.Body)
			}
			status := func() {
				t.Helper()
				if code, _, b := doAt(t, old, "GET", api+"/alerting/status", nil); code != 200 || !strings.Contains(string(b), `"kind":"audit_copy_behind"`) {
					t.Errorf("the old status: %d %s", code, b)
				}
			}
			status()
			waitUntil(t, 90*time.Second, "a whole visit of the old watchdog", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM pipeline_notify_state WHERE checked_at > $1::timestamptz", at) == 1
			})
			status()
			ours("1 resolved, 2 firing")
		})
	}
}
