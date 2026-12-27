//go:build itest

package store

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestOldVersionsUpgrade (#771, T11-012): from schema 43 a contact point that only a version no
// dispatcher can still use names is held before the upgrade and free after it; the version in use holds
// one as before.
func TestOldVersionsUpgrade(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{Seed: testSeed, FS: storetest.AheadFS(t, 43)}.BindDefaultsForTest()); err != nil {
				t.Fatal(err)
			}
			d := openApp(t, db)
			d.BindDefaultsForTest() // the schema has no pulsus_bind_org of this release yet
			org := newOrg(t, db, "org-up")
			w, x, y := seedContactPoint(t, d, org, "cp-w"), seedContactPoint(t, d, org, "cp-x"), seedContactPoint(t, d, org, "cp-y")
			s := storetest.OpenSession(t, db.SuperURL)
			s.String("SELECT set_config('pulsus.dispatcher', '3', false)")
			for v, cp := range []uuid.UUID{w, x, y} {
				s.String(`INSERT INTO notification_policies (org_id, version, tree, created_at, created_by_kind)
					SELECT $1, $2, jsonb_build_object('receiver', uid), now(), 'local' FROM contact_points WHERE id = $3 RETURNING 'ok'`, uuid.UUID(org), v+1, cp)
			}
			s.String("INSERT INTO dispatch_state (org_id, enabled_at, policy_version) VALUES ($1, now(), 1) RETURNING 'ok'", uuid.UUID(org))
			del := func(cp uuid.UUID) string {
				return SQLState(d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error { return tx.SoftDeleteContactPoint(ctx, cp) }))
			}
			if got := del(x); got != "PD409" {
				t.Errorf("schema 43: the delete of the version in between's: %q, want PD409", got)
			}
			if _, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{Seed: testSeed}); err != nil {
				t.Fatal(err)
			}
			for _, tc := range []struct {
				what, want string
				cp         uuid.UUID
			}{{"the version in use", "PD409", w}, {"the newest", "PD409", y}, {"the version in between", "", x}} {
				if got := del(tc.cp); got != tc.want {
					t.Errorf("schema 44: the delete of the one that %s names: %q, want %q", tc.what, got, tc.want)
				}
			}
		})
	}
}

// TestLeaseHoldBounded (#771 review r1 #1): a transaction whose delete made the trigger lock the leader's
// lease is ended by Postgres when it stalls, whoever runs it: the previous release sets no limit itself.
// One that had no need of the lease keeps its limits.
func TestLeaseHoldBounded(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-l")
			x, y, z := seedContactPoint(t, d, org, "cp-x"), seedContactPoint(t, d, org, "cp-y"), seedContactPoint(t, d, org, "cp-z")
			for v, cp := range []uuid.UUID{x, y} {
				storetest.Exec(t, db.SuperURL, `INSERT INTO notification_policies (org_id, version, tree, created_at, created_by_kind)
					SELECT $1, $2, jsonb_build_object('receiver', uid), now(), 'local' FROM contact_points WHERE id = $3`, uuid.UUID(org), v+1, cp)
			}
			for _, tc := range []struct {
				what, want string
				cp         uuid.UUID
			}{{"an older version", "2s 2s", x}, {"no version", "0 0", z}} {
				var got string
				if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					if err := tx.SoftDeleteContactPoint(ctx, tc.cp); err != nil {
						return err
					}
					return tx.tx.QueryRow(ctx, "SELECT current_setting('statement_timeout') || ' ' || current_setting('idle_in_transaction_session_timeout')").Scan(&got)
				}); err != nil || got != tc.want {
					t.Errorf("named by %s: limits %q (%v), want %q", tc.what, got, err, tc.want)
				}
			}
		})
	}
}

// TestPolicyWaitsPlan (#771): looking for an alert's event among 100 000 heartbeats that wait reads the
// pending index, not every waiting event.
func TestPolicyWaitsPlan(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-w")
			storetest.Exec(t, db.SuperURL, `INSERT INTO alert_events (org_id, kind, idem_key, fencing, body)
				SELECT $1, 'heartbeat', sha256(int4send(i)), 1, '{}'::jsonb FROM generate_series(1, 100000) i`, uuid.UUID(org))
			storetest.Exec(t, db.SuperURL, "ANALYZE alert_events")
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				var waits bool
				if err := tx.tx.QueryRow(ctx, "SELECT pulsus_policy_waits($1)", uuid.UUID(org)).Scan(&waits); err != nil || waits {
					t.Errorf("waits %v (%v) with heartbeats only, want false", waits, err)
				}
				// The function's own body, so that the plan is of what it runs.
				var body string
				if err := tx.tx.QueryRow(ctx, "SELECT prosrc FROM pg_proc WHERE proname = 'pulsus_policy_waits'").Scan(&body); err != nil {
					return err
				}
				var plan json.RawMessage
				if err := tx.tx.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+strings.ReplaceAll(body, "= org", "= '"+uuid.UUID(org).String()+"'")).Scan(&plan); err != nil {
					return err
				}
				var p []struct {
					Plan struct {
						Hit  int64 `json:"Shared Hit Blocks"`
						Read int64 `json:"Shared Read Blocks"`
					} `json:"Plan"`
				}
				if err := json.Unmarshal(plan, &p); err != nil {
					return err
				}
				if n := p[0].Plan.Hit + p[0].Plan.Read; n > 20 {
					t.Errorf("%d blocks read, want at most 20: %s", n, plan)
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}
