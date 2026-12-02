//go:build itest

package store

import (
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestJobLeasesSeeded: the migration seeds both leases free (T11 §4.6, ADR-0073 §2).
func TestJobLeasesSeeded(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			rows := storetest.QueryRows(t, db.SuperURL, `SELECT job_key, holder::text, fencing::text,
				(acquired_at = '-infinity' AND renewed_at = '-infinity' AND expires_at = '-infinity')::text
				FROM job_leases ORDER BY job_key`)
			want := [][]string{
				{"alerting/leader", "00000000-0000-0000-0000-000000000000", "0", "true"},
				{"alerting/watchdog", "00000000-0000-0000-0000-000000000000", "0", "true"},
			}
			if len(rows) != len(want) {
				t.Fatalf("job_leases rows %v, want %v", rows, want)
			}
			for i := range want {
				for j := range want[i] {
					if rows[i][j] != want[i][j] {
						t.Errorf("row %d = %v, want %v", i, rows[i], want[i])
						break
					}
				}
			}
			// '-infinity' reads as the zero time through the store.
			d, err := Open(itestCtx(t), db.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			conn, err := d.OpenLeaseConn(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			res, err := conn.TryAcquire(itestCtx(t), "alerting/watchdog", [16]byte{1}, 0)
			if err != nil {
				t.Fatal(err)
			}
			if !res.Acquired || res.Row.Fencing != 1 {
				t.Errorf("acquire of the seeded watchdog lease = %+v, want acquired with token 1", res)
			}
		})
	}
}

// TestCoordinationGrants: pulsus_app may update but never insert or delete a lease; members is
// plain CRUD (T11 §4.6).
func TestCoordinationGrants(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			if code := storetest.ExecCode(t, db.AppURL, "INSERT INTO job_leases VALUES ('x', gen_random_uuid(), 0, now(), now(), now())"); code != "42501" {
				t.Errorf("pulsus_app INSERT job_leases: SQLSTATE %q, want 42501", code)
			}
			if code := storetest.ExecCode(t, db.AppURL, "DELETE FROM job_leases"); code != "42501" {
				t.Errorf("pulsus_app DELETE job_leases: SQLSTATE %q, want 42501", code)
			}
			if code := storetest.ExecCode(t, db.AppURL, "UPDATE job_leases SET renewed_at = renewed_at"); code != "" {
				t.Errorf("pulsus_app UPDATE job_leases: SQLSTATE %q, want success", code)
			}
			for _, sql := range []string{
				"INSERT INTO members (instance, name, roles, version, started_at, heartbeat) VALUES ('01938a3b-0000-7000-8000-000000000001', 'h', '{all}', 'v', now(), now())",
				"UPDATE members SET heartbeat = now()",
				"SELECT * FROM members",
				"DELETE FROM members",
			} {
				if code := storetest.ExecCode(t, db.AppURL, sql); code != "" {
					t.Errorf("pulsus_app %s: SQLSTATE %q", sql, code)
				}
			}
		})
	}
}
