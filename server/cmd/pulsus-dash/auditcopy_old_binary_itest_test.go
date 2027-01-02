//go:build itest

package main

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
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
