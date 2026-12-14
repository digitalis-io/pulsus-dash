//go:build itest

package store

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestIncidentResolveGuard (#695 §3.1, r1 #5): as pulsus_app, no write reopens a human-resolved
// incident, clears its resolved_by, re-activates its member or adds a member to it; a
// grouper-resolved incident still reopens.
func TestIncidentResolveGuard(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org := core.OrgID(uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
			i1, i2 := uuid.New(), uuid.New()
			ra, rb, rc := uuid.New(), uuid.New(), uuid.New()
			storetest.Exec(t, db.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at,
				resolved_at) VALUES ($1, $2, 1, 'I1', 'SEV2', 'resolved', now() - interval '10 min', now() - interval '10 min',
				now() - interval '1 min', now() - interval '1 min')`, uuid.UUID(org), i1)
			storetest.Exec(t, db.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at,
				resolved_at) VALUES ($1, $2, 2, 'I2', 'SEV2', 'resolved', now() - interval '10 min', now() - interval '10 min',
				now() - interval '1 min', now() - interval '1 min')`, uuid.UUID(org), i2)
			member := `INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at, active, left_at)
				VALUES ($1, $2, $3, '\x0000000000000001', 'e1', now() - interval '10 min', now() - interval '10 min', false, now() - interval '1 min')`
			storetest.Exec(t, db.SuperURL, member, uuid.UUID(org), i1, ra)
			storetest.Exec(t, db.SuperURL, member, uuid.UUID(org), i2, rb)
			// The human resolve sets resolved_by after its members left (the guard freezes them from here).
			storetest.Exec(t, db.SuperURL, "UPDATE incidents SET resolved_by = $2 WHERE id = $1", i1, core.LocalActor().ID)
			snap := func(id uuid.UUID) string {
				return storetest.QueryString(t, db.SuperURL, `SELECT (SELECT i::text FROM incidents i WHERE i.id = $1) || '|' ||
					(SELECT coalesce(string_agg(a::text, ';' ORDER BY a.rule_id), '') FROM incident_alerts a WHERE a.incident_id = $1)`, id)
			}
			before := snap(i1)
			d, err := Open(itestCtx(t), db.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			for _, stmt := range []string{
				"UPDATE incidents SET status = 'open', resolved_at = NULL WHERE id = $1",
				"UPDATE incidents SET resolved_by = NULL WHERE id = $1",
				"UPDATE incidents SET status = 'open', resolved_at = NULL, resolved_by = NULL WHERE id = $1",
				"UPDATE incident_alerts SET active = true, left_at = NULL WHERE incident_id = $1",
				// Moved out of the human-resolved incident and changed in one update (code review r2 #1).
				"UPDATE incident_alerts SET incident_id = '" + i2.String() + "', active = true, left_at = NULL WHERE incident_id = $1",
				`INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, joined_at, last_enter_at, active)
				  SELECT org_id, id, '` + rc.String() + `', '\x0000000000000002', now(), now(), true FROM incidents WHERE id = $1`,
				`INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, joined_at, last_enter_at, active)
				  SELECT org_id, id, '` + ra.String() + `', '\x0000000000000001', now(), now(), true FROM incidents WHERE id = $1
				  ON CONFLICT (org_id, incident_id, rule_id, labels_hash) DO UPDATE SET active = true, left_at = NULL, last_enter_at = excluded.last_enter_at`,
			} {
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					_, err := tx.tx.Exec(ctx, stmt, i1)
					return err
				})
				if err != nil {
					t.Fatalf("%s: %v", stmt, err)
				}
				if after := snap(i1); after != before {
					t.Errorf("%s changed I1:\nbefore %s\nafter  %s", stmt, before, after)
				}
			}
			for _, stmt := range []string{"UPDATE incidents SET status = 'open', resolved_at = NULL WHERE id = $1",
				"UPDATE incident_alerts SET active = true, left_at = NULL WHERE incident_id = $1"} {
				if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					_, err := tx.tx.Exec(ctx, stmt, i2)
					return err
				}); err != nil {
					t.Fatalf("%s: %v", stmt, err)
				}
			}
			if got := storetest.QueryString(t, db.SuperURL, `SELECT i.status || ' ' || a.active::text FROM incidents i JOIN incident_alerts a
				ON a.incident_id = i.id WHERE i.id = $1`, i2); got != "open true" {
				t.Errorf("grouper-resolved I2 after a reopen: %s, want open true", got)
			}
		})
	}
}
