//go:build itest

package store

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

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

// TestListenWakes (#586): the production listener signals ready once LISTEN is active and again
// after a reconnect, so a release NOTIFY sent while it was disconnected is recovered by the attempt
// that signal triggers; a NOTIFY on a live listener wakes.
func TestListenWakes(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d, err := Open(itestCtx(t), db.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			ctx, cancel := context.WithCancel(itestCtx(t))
			done := make(chan error, 1)
			wake, ready := make(chan struct{}, 1), make(chan struct{}, 1)
			go func() { done <- d.Listen(ctx, wake, ready) }()
			defer func() {
				cancel()
				if err := <-done; err != nil {
					t.Errorf("Listen: %v", err)
				}
			}()
			wait := func(ch chan struct{}, what string) {
				t.Helper()
				select {
				case <-ch:
				case <-time.After(10 * time.Second):
					t.Fatalf("no %s", what)
				}
			}
			waitWake := func(what string) { t.Helper(); wait(wake, "wake "+what) }
			wait(ready, "ready signal when LISTEN became active")
			listener := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT COALESCE(max(pid), 0)::text FROM pg_stat_activity
					WHERE datname = current_database() AND query = 'LISTEN dash_alerting_lease'`)
			}
			pid := listener()
			if pid == "0" {
				t.Fatal("no backend runs LISTEN dash_alerting_lease")
			}
			storetest.Exec(t, db.SuperURL, "NOTIFY dash_alerting_lease, 'alerting/leader'")
			waitWake("for a NOTIFY")
			// Disconnect the listener; a release NOTIFY sent now is lost, and the reconnect wake
			// stands in for it.
			storetest.Exec(t, db.SuperURL, "SELECT pg_terminate_backend($1::int)", pid)
			// Strictly while no listener exists (the reconnect waits 1 s): this NOTIFY is lost.
			deadline := time.Now().Add(5 * time.Second)
			for listener() != "0" {
				if time.Now().After(deadline) {
					t.Fatal("the listener backend never went away")
				}
				time.Sleep(5 * time.Millisecond)
			}
			storetest.Exec(t, db.SuperURL, "NOTIFY dash_alerting_lease, 'alerting/leader'")
			if l := listener(); l != "0" {
				t.Fatalf("a listener (%s) was back before the NOTIFY; the test needs it down", l)
			}
			wait(ready, "ready signal after the reconnect")
			select {
			case <-wake:
				t.Error("a wake for the NOTIFY sent while disconnected; it should be lost (and recovered by ready)")
			default:
			}
			if p := listener(); p == "0" || p == pid {
				t.Errorf("listener backend %s after the reconnect (was %s), want a new one", p, pid)
			}
			storetest.Exec(t, db.SuperURL, "NOTIFY dash_alerting_lease, 'alerting/leader'")
			waitWake("for a NOTIFY after the reconnect")
		})
	}
}

// TestReachablePeers (#593 §3.6): a peer qualifies with a heartbeat within live, no wedged flag
// and a numeric okAtMs within fresh of the Postgres clock; self never does.
func TestReachablePeers(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			id := func(n int) uuid.UUID { return uuid.MustParse(fmt.Sprintf("01938a3b-0000-7000-8000-%012d", n)) }
			self, p1, p2, p3, p4, p5, p6 := id(100), id(1), id(2), id(3), id(4), id(5), id(6)
			okAt := func(ago string) string {
				return `jsonb_build_object('pulsusdb', jsonb_build_object('okAtMs', (extract(epoch FROM now()) * 1000 - ` + ago + `)::bigint))`
			}
			for _, r := range []struct {
				id        uuid.UUID
				heartbeat string
				stats     string
			}{
				{self, "now()", okAt("0")},
				{p1, "now()", okAt("29500")},
				{p2, "now() - interval '20 seconds'", okAt("0")},
				{p3, "now()", okAt("30500")},
				{p4, "now()", `'{"pulsusdb": {"okAtMs": "x"}}'::jsonb`},
				{p5, "now()", okAt("0") + ` || '{"querySourceWedged": true}'::jsonb`},
				{p6, "now()", "NULL"},
			} {
				storetest.Exec(t, db.SuperURL, `INSERT INTO members (instance, name, roles, version, started_at, heartbeat, stats)
					VALUES ($1, 'h', '{all}', 'v', now(), `+r.heartbeat+`, `+r.stats+`)`, r.id)
			}
			d, err := Open(itestCtx(t), db.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			ctx, cancel := context.WithTimeout(itestCtx(t), 2*time.Second)
			defer cancel()
			got, err := d.ReachablePeers(ctx, self, 15*time.Second, 30*time.Second)
			if err != nil {
				t.Fatal(err)
			}
			if len(got) != 1 || got[0] != p1 {
				t.Errorf("ReachablePeers = %v, want [%s]", got, p1)
			}
		})
	}
}
