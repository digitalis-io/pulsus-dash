//go:build itest

package store

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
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

// TestReachablePeers (#593 §3.4): a peer qualifies with a heartbeat within live, no wedged flag
// and a numeric okAtMs within fresh of the Postgres clock; self never does. The freshest answer
// comes first, then the lowest instance.
func TestReachablePeers(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			id := func(n int) uuid.UUID { return uuid.MustParse(fmt.Sprintf("01938a3b-0000-7000-8000-%012d", n)) }
			self, p1, p2, p3, p4, p5, p6 := id(100), id(1), id(2), id(3), id(4), id(5), id(6)
			p7, p8 := id(8), id(7) // P8 < P7, the same okAtMs
			recent := storetest.QueryInt(t, db.SuperURL, "SELECT (extract(epoch FROM now()) * 1000 - 1000)::bigint")
			fixed := `jsonb_build_object('pulsusdb', jsonb_build_object('okAtMs', ` + strconv.FormatInt(recent, 10) + `))`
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
				{p7, "now()", fixed},
				{p8, "now()", fixed},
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
			if want := []uuid.UUID{p8, p7, p1}; !slices.Equal(got, want) {
				t.Errorf("ReachablePeers = %v, want %v", got, want)
			}
		})
	}
}

// leaseMs reads a job_leases timestamp column of key as Unix ms (-1 for NULL).
func leaseMs(t *testing.T, db *storetest.TestDB, key, col string) int64 {
	t.Helper()
	return storetest.QueryInt(t, db.SuperURL, `SELECT coalesce(floor(extract(epoch FROM `+col+`) * 1000)::bigint, -1) FROM job_leases WHERE job_key = $1`, key)
}

// handoffEnv is a migrated database, the app's store and one lease connection.
func handoffEnv(t *testing.T, c storetest.Cluster) (*storetest.TestDB, *Db, *LeaseConn) {
	t.Helper()
	db := migrated(t, c)
	d, err := Open(itestCtx(t), db.AppURL, 4)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(d.Close)
	conn, err := d.OpenLeaseConn(itestCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(conn.Close)
	return db, d, conn
}

var (
	holderH = uuid.MustParse("01938a3b-0000-7000-8000-00000000a001")
	holderS = uuid.MustParse("01938a3b-0000-7000-8000-00000000a002")
	holderX = uuid.MustParse("01938a3b-0000-7000-8000-00000000a003")
)

// TestYieldLeaseHandoff (#593 §11.1): YieldLease hands the live lease of the fence to the
// successor with its NOTIFY; any other candidate sees the handoff's end as the expiry and cannot
// acquire before it; the successor acquires with the next token and clears the handoff. A silent
// successor's handoff lapses at handoff_until.
func TestYieldLeaseHandoff(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, d, conn := handoffEnv(t, c)
			ctx := itestCtx(t)
			const key, ttl = "alerting/leader", 2 * time.Second
			res, err := conn.TryAcquire(ctx, key, holderH, ttl)
			if err != nil || !res.Acquired {
				t.Fatalf("H acquire: %+v, %v", res, err)
			}
			tok := res.Row.Fencing
			lctx, cancel := context.WithCancel(ctx)
			defer cancel()
			wake, ready := make(chan struct{}, 4), make(chan struct{}, 4)
			go func() { _ = d.Listen(lctx, wake, ready) }()
			select {
			case <-ready:
			case <-time.After(10 * time.Second):
				t.Fatal("LISTEN not active")
			}
			if ok, err := d.YieldLease(ctx, core.Fence{JobKey: key, Holder: holderH, Token: tok - 1}, holderS, ttl); ok || err != nil {
				t.Errorf("YieldLease of an older token: %v, %v; want false", ok, err)
			}
			if ok, err := d.YieldLease(ctx, core.Fence{JobKey: key, Holder: holderH, Token: tok}, holderS, ttl); !ok || err != nil {
				t.Fatalf("YieldLease: %v, %v; want true", ok, err)
			}
			select {
			case <-wake:
			case <-time.After(5 * time.Second):
				t.Error("no NOTIFY with the yield")
			}
			until := leaseMs(t, db, key, "handoff_until")
			if s := storetest.QueryRows(t, db.SuperURL, "SELECT coalesce(successor::text, '') FROM job_leases WHERE job_key = $1", key); s[0][0] != holderS.String() {
				t.Errorf("successor %q, want %s", s[0][0], holderS)
			}
			x, err := conn.TryAcquire(ctx, key, holderX, ttl)
			if err != nil || x.Acquired || x.Row.ExpiresAt.UnixMilli() != until {
				t.Errorf("X during the handoff: %+v, %v; want not acquired, expiry = handoff_until %d", x, err, until)
			}
			sres, err := conn.TryAcquire(ctx, key, holderS, ttl)
			if err != nil || !sres.Acquired || sres.Row.Fencing != tok+1 {
				t.Fatalf("S acquire: %+v, %v; want acquired with token %d", sres, err, tok+1)
			}
			if leaseMs(t, db, key, "handoff_until") != -1 ||
				storetest.QueryRows(t, db.SuperURL, "SELECT (successor IS NULL)::text FROM job_leases WHERE job_key = $1", key)[0][0] != "true" {
				t.Error("the successor's acquisition left the handoff columns set")
			}

			// A silent successor: the handoff lapses at handoff_until.
			const key2 = "alerting/watchdog"
			res, err = conn.TryAcquire(ctx, key2, holderH, ttl)
			if err != nil || !res.Acquired {
				t.Fatalf("H acquire %s: %+v, %v", key2, res, err)
			}
			if ok, err := d.YieldLease(ctx, core.Fence{JobKey: key2, Holder: holderH, Token: res.Row.Fencing}, holderS, ttl); !ok || err != nil {
				t.Fatalf("YieldLease %s: %v, %v", key2, ok, err)
			}
			until = leaseMs(t, db, key2, "handoff_until")
			pgNow := storetest.QueryInt(t, db.SuperURL, "SELECT (extract(epoch FROM now()) * 1000)::bigint")
			time.Sleep(time.Duration(until-pgNow-50) * time.Millisecond)
			early, err := conn.TryAcquire(ctx, key2, holderX, ttl)
			if err != nil {
				t.Fatal(err)
			}
			if early.Row.PGNow.UnixMilli() < until && early.Acquired {
				t.Errorf("X acquired at %d, before handoff_until %d", early.Row.PGNow.UnixMilli(), until)
			}
			time.Sleep(100 * time.Millisecond)
			late, err := conn.TryAcquire(ctx, key2, holderX, ttl)
			if err != nil || !late.Acquired {
				t.Errorf("X after handoff_until: %+v, %v; want acquired", late, err)
			}
		})
	}
}

// schema37Acquire is TryAcquireLease as schema 37 shipped it (a binary of the previous release in
// a roll).
const schema37Acquire = `WITH acq AS (UPDATE job_leases SET holder = $2, fencing = fencing + 1, acquired_at = now(),
         renewed_at = now(), expires_at = now() + $3::bigint * interval '1 millisecond'
   WHERE job_leases.job_key = $1 AND expires_at <= now() RETURNING holder, fencing, acquired_at, expires_at)
SELECT (a.fencing IS NOT NULL OR (l.holder = $2 AND l.expires_at > now()))::bool AS acquired
  FROM job_leases l LEFT JOIN acq a ON true WHERE l.job_key = $1`

// TestSchema37AcquiresFreeLease (#743): outside a handoff the bar does not apply to an older binary.
// A schema-37 acquire on the seeded free leader lease (expiry '-infinity') takes it with token 1:
// during a roll a previous release may lead (ADR-0079).
func TestSchema37AcquiresFreeLease(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			ctx := itestCtx(t)
			pc, err := pgx.Connect(ctx, db.AppURL)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = pc.Close(context.Background()) }()
			const key = "alerting/leader"
			holderO := uuid.New()
			var acquired bool
			n := 0
			rows, err := pc.Query(ctx, schema37Acquire, key, holderO, int64(6000))
			if err != nil {
				t.Fatal(err)
			}
			for rows.Next() {
				n++
				if err := rows.Scan(&acquired); err != nil {
					t.Fatal(err)
				}
			}
			if rows.Close(); rows.Err() != nil || n != 1 || !acquired {
				t.Fatalf("schema-37 acquire of the free lease: %d rows, acquired %v, err %v; want one row, acquired", n, acquired, rows.Err())
			}
			got := storetest.QueryRows(t, db.SuperURL, `SELECT holder::text, fencing::text, (expires_at > now())::text
				FROM job_leases WHERE job_key = $1`, key)
			if len(got) != 1 || got[0][0] != holderO.String() || got[0][1] != "1" || got[0][2] != "true" {
				t.Errorf("lease row %v, want holder %s, token 1, live", got, holderO)
			}
		})
	}
}

// TestHandoffBarTrigger (#593 plan r8 #1): the job_leases_handoff_bar trigger skips every acquiring
// UPDATE by anyone but the successor during a handoff, whatever binary sends it: (a) a candidate's
// acquire, a schema-37 acquire, a raw acquiring UPDATE and the yielder's own acquire are not
// applied (one result row, not acquired, no error), the successor's is; (b) after handoff_until any
// candidate acquires; (c) on a live lease with a past handoff, renew and release apply; (d) on an
// expired row in a handoff, the watchdog's vacancy stamp applies.
func TestHandoffBarTrigger(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, d, conn := handoffEnv(t, c)
			ctx := itestCtx(t)
			const key, ttl = "alerting/leader", 2 * time.Second
			res, err := conn.TryAcquire(ctx, key, holderH, 10*time.Second)
			if err != nil || !res.Acquired {
				t.Fatalf("H acquire: %+v, %v", res, err)
			}
			tok := res.Row.Fencing
			if ok, err := d.YieldLease(ctx, core.Fence{JobKey: key, Holder: holderH, Token: tok}, holderS, ttl); !ok || err != nil {
				t.Fatalf("YieldLease: %v, %v", ok, err)
			}
			fencing := func() int64 {
				return storetest.QueryInt(t, db.SuperURL, "SELECT fencing FROM job_leases WHERE job_key = $1", key)
			}

			// (a)
			if x, err := conn.TryAcquire(ctx, key, holderX, ttl); err != nil || x.Acquired {
				t.Errorf("(a) X's acquire: %+v, %v; want not acquired, no error", x, err)
			}
			pc, err := pgx.Connect(ctx, db.AppURL)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = pc.Close(context.Background()) }()
			var acquired bool
			n := 0
			rows, err := pc.Query(ctx, schema37Acquire, key, holderX, int64(2000))
			if err != nil {
				t.Fatal(err)
			}
			for rows.Next() {
				n++
				if err := rows.Scan(&acquired); err != nil {
					t.Fatal(err)
				}
			}
			if rows.Close(); rows.Err() != nil || n != 1 || acquired {
				t.Errorf("(a) schema-37 acquire: %d rows, acquired %v, err %v; want one row, not acquired", n, acquired, rows.Err())
			}
			tag, err := pc.Exec(ctx, `UPDATE job_leases SET holder = $2, fencing = fencing + 1, expires_at = now() + interval '10 seconds'
				WHERE job_key = $1`, key, holderX)
			if err != nil || tag.RowsAffected() != 0 {
				t.Errorf("(a) raw acquiring UPDATE: %v rows, %v; want 0, no error", tag.RowsAffected(), err)
			}
			if h, err := conn.TryAcquire(ctx, key, holderH, ttl); err != nil || h.Acquired {
				t.Errorf("(a) the yielder's acquire: %+v, %v; want not acquired", h, err)
			}
			if f := fencing(); f != tok {
				t.Errorf("(a) fencing %d after the barred updates, want %d", f, tok)
			}
			s, err := conn.TryAcquire(ctx, key, holderS, ttl)
			if err != nil || !s.Acquired || s.Row.Fencing != tok+1 {
				t.Fatalf("(a) the successor's acquire: %+v, %v; want acquired, token %d", s, err, tok+1)
			}

			// (b) a silent successor: anyone acquires after handoff_until.
			if ok, err := d.YieldLease(ctx, core.Fence{JobKey: key, Holder: holderS, Token: tok + 1}, holderH, ttl); !ok || err != nil {
				t.Fatalf("(b) YieldLease: %v, %v", ok, err)
			}
			time.Sleep(ttl + 100*time.Millisecond)
			x, err := conn.TryAcquire(ctx, key, holderX, 10*time.Second)
			if err != nil || !x.Acquired || x.Row.Fencing != tok+2 {
				t.Fatalf("(b) X after the handoff: %+v, %v; want acquired, token %d", x, err, tok+2)
			}

			// (c) a live lease with a past handoff: renew and release apply.
			storetest.Exec(t, db.SuperURL, "UPDATE job_leases SET successor = $2, handoff_until = now() - interval '1 second' WHERE job_key = $1", key, holderS)
			fx := core.Fence{JobKey: key, Holder: holderX, Token: tok + 2}
			if _, _, ok, err := conn.Renew(ctx, fx, 10*time.Second); !ok || err != nil {
				t.Errorf("(c) renew: %v, %v; want applied", ok, err)
			}
			if ok, err := d.Release(ctx, key, holderX); !ok || err != nil {
				t.Errorf("(c) release: %v, %v; want applied", ok, err)
			}

			// (d) an expired, unstamped row in a handoff: the watchdog's stamp applies.
			storetest.Exec(t, db.SuperURL, `UPDATE job_leases SET expires_at = now() - interval '1 second', vacant_since = NULL,
				successor = $2, handoff_until = now() + interval '10 seconds' WHERE job_key = $1`, key, holderS)
			if ok, err := d.MarkLeaderVacancy(ctx); !ok || err != nil {
				t.Errorf("(d) vacancy stamp: %v, %v; want stamped", ok, err)
			}
		})
	}
}
