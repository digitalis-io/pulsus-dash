//go:build itest

package main

import (
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// auditLinesMigration is the schema version that added the cursor of the audit log's lines (ENT-019).
const auditLinesMigration = 60

// itest:audit-lines-old-binary (T11-012): a server of the release before works on at schema 60, and what it writes into the log gets its lines from this one beside it.
func TestAuditLinesOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= auditLinesMigration {
		t.Skip("needs a previous release before migration 60")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, env := migratedDB(t, c, "log:\n  audit: stream\n")
			old, stop := startOldStoppable(t, bin, db, "alerting:\n  delivery:\n    enabled: false\n")
			defer stop()
			s := startServe(t, cfg, env)
			s.waitReady(t)
			waitUntil(t, 10*time.Second, "the start", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_line_cursors") == 1
			})
			for i, addr := range []string{old, s.addr, old} {
				if code, _, b := doAt(t, addr, "POST", api+"/folders", []byte(`{"title":"Folder `+string(rune('a'+i))+`","parent":"root"}`)); code != 201 {
					t.Fatalf("a change: %d %s", code, b)
				}
			}
			waitUntil(t, 20*time.Second, "three lines", func() bool { return len(auditLines(t, s.stderr.String())) == 3 })
			for i, l := range auditLines(t, s.stderr.String()) {
				if l["name"] != "Folder "+string(rune('a'+i)) {
					t.Errorf("line %d: %v", i, l)
				}
			}
			s.stop(t)
		})
	}
}
