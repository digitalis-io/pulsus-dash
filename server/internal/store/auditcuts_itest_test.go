//go:build itest

package store

import (
	"fmt"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:audit-cuts-migration (T11-012, T11-017): migration 59 gives every log whose first months are gone already the hash that its oldest entry follows on from, the hash of its last one to a log of
// which nothing is left, and none to one that has its very first entry, or never had one.
func TestMigration59(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			migrateTo(t, db, 58)
			orgs := []core.OrgID{newOrg(t, db, "cut"), newOrg(t, db, "whole"), newOrg(t, db, "empty"), newOrg(t, db, "gone")}
			storetest.Exec(t, db.SuperURL, "INSERT INTO audit_chain_heads (org_id, last_at, last_id, last_hash) VALUES ($1, '2025-01-02', gen_random_uuid(), sha256('gone'))", uuid.UUID(orgs[3]))
			for i, prev := range []string{"sha256('gone')", "NULL"} {
				for n := range 3 {
					if n > 0 {
						prev = "sha256('before')"
					}
					storetest.Exec(t, db.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, prev_hash, hash)
						VALUES ($1, 13, now() + $2 * interval '1 second', gen_random_uuid(), 'local', 'test', `+prev+`, sha256('x'))`, uuid.UUID(orgs[i]), n)
				}
			}
			migrateTo(t, db, 59)
			got := storetest.QueryRows(t, db.SuperURL, `SELECT o.slug, (c.hash = sha256('gone'))::text, (c.at < coalesce((SELECT min(at) FROM audit_events e WHERE e.org_id = c.org_id), '2025-01-03'))::text
				FROM audit_chain_cuts c JOIN orgs o ON o.id = c.org_id ORDER BY 1`)
			if fmt.Sprint(got) != "[[cut true true] [gone true true]]" {
				t.Errorf("cuts: %v", got)
			}
			// Only whole months that were over for 13 months went, so no cut is newer than that.
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_chain_cuts WHERE at >= (date_trunc('month', pulsus_retention_floor('audit', 13, NULL) AT TIME ZONE 'UTC')) AT TIME ZONE 'UTC'"); n != 0 {
				t.Errorf("%d cuts are of a time that wasn't dropped yet", n)
			}
		})
	}
}

// It waits for who writes an entry, and holds the others up for a moment only.
func TestMigration59BesideWriter(t *testing.T) {
	besideWriter(t, 59, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash)
		SELECT bootstrap_org_id, 13, now(), gen_random_uuid(), 'local', 'test', sha256('x') FROM install_state; SELECT pg_sleep(0.02)`, "audit_events", "audit_chain_heads", "retention_policies", "install_state")
}
