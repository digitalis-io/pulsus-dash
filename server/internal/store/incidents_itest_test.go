//go:build itest

package store

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"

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

// TestMergeGuard (#693 §3.1, code review r1 #1): as pulsus_app, a merged incident stays resolved,
// merged and acked as the merge left it (a previous release's reopen and ack clearing included) and
// its members stay as the merge left them; it may be re-pointed to another incident, never cleared.
func TestMergeGuard(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org := core.OrgID(uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
			i1, i2, i3 := uuid.New(), uuid.New(), uuid.New()
			rb, rc := uuid.New(), uuid.New()
			for n, id := range []uuid.UUID{i1, i2, i3} {
				storetest.Exec(t, db.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
					VALUES ($1, $2, $3, 'I', 'SEV2', 'open', now() - interval '10 min', now() - interval '10 min', now() - interval '1 min')`,
					uuid.UUID(org), id, n+1)
			}
			storetest.Exec(t, db.SuperURL, `INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at, active, left_at)
				VALUES ($1, $2, $3, '\x0000000000000001', 'e2', now() - interval '10 min', now() - interval '10 min', false, now() - interval '1 min')`,
				uuid.UUID(org), i2, rb)
			storetest.Exec(t, db.SuperURL, `UPDATE incidents SET status = 'resolved', resolved_at = now() - interval '1 min', merged_into = $2,
				acked_at = now() - interval '5 min', acked_by = $3 WHERE id = $1`, i2, i3, core.LocalActor().ID)
			snap := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT (SELECT i.status || ' ' || i.resolved_at::text || ' ' || coalesce(i.merged_into::text, 'null') || ' ' ||
					coalesce(i.acked_at::text, 'unacked') || ' ' || coalesce(i.acked_by::text, 'nobody')
					FROM incidents i WHERE i.id = $1) || '|' || (SELECT coalesce(string_agg(a::text, ';' ORDER BY a.rule_id), '') FROM incident_alerts a
					WHERE a.incident_id = $1)`, i2)
			}
			before := snap()
			d, err := Open(itestCtx(t), db.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			exec := func(stmt string) {
				t.Helper()
				if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					_, err := tx.tx.Exec(ctx, stmt, i2)
					return err
				}); err != nil {
					t.Fatalf("%s: %v", stmt, err)
				}
			}
			for _, stmt := range []string{
				"UPDATE incidents SET status = 'open', resolved_at = NULL WHERE id = $1",
				// A previous release's upsert reopening it, and its ClearIncidentAcks.
				"UPDATE incidents SET status = 'open', resolved_at = NULL, acked_at = NULL, acked_by = NULL WHERE id = $1",
				"UPDATE incidents SET acked_at = NULL, acked_by = NULL WHERE id = $1 AND acked_at IS NOT NULL",
				"UPDATE incidents SET merged_into = NULL WHERE id = $1",
				"UPDATE incident_alerts SET active = true, left_at = NULL WHERE incident_id = $1",
				`INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, joined_at, last_enter_at, active)
				  SELECT org_id, id, '` + rc.String() + `', '\x0000000000000002', now(), now(), true FROM incidents WHERE id = $1`,
			} {
				exec(stmt)
				if after := snap(); after != before {
					t.Errorf("%s changed I2:\nbefore %s\nafter  %s", stmt, before, after)
				}
			}
			exec("UPDATE incidents SET merged_into = '" + i1.String() + "' WHERE id = $1")
			if got := storetest.QueryString(t, db.SuperURL, "SELECT status || ' ' || merged_into::text FROM incidents WHERE id = $1", i2); got != "resolved "+i1.String() {
				t.Errorf("re-pointed I2: %s, want resolved and merged into I1", got)
			}
		})
	}
}

// TestOriginResultsRLS (T11-003): a result names an incident of its own organisation (composite
// foreign key) and is written for the transaction's organisation only (RLS).
func TestOriginResultsRLS(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			a, b := core.OrgID(uuid.New()), core.OrgID(uuid.New())
			for _, o := range []core.OrgID{a, b} {
				storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, 'O')", uuid.UUID(o), "o-"+uuid.UUID(o).String()[:8])
			}
			inc := uuid.New()
			storetest.Exec(t, db.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
				VALUES ($1, $2, 1, 'I', 'SEV2', 'open', now(), now(), now())`, uuid.UUID(a), inc)
			ins := "INSERT INTO incident_origin_results (org_id, incident_id, unit, explained) VALUES ($1, $2, 'u', '{}')"
			if code := storetest.OrgExecCode(t, db.AppURL, b, ins, uuid.UUID(b), inc); code != "23503" {
				t.Errorf("org B naming org A's incident: SQLSTATE %q, want 23503", code)
			}
			if code := storetest.OrgExecCode(t, db.AppURL, b, ins, uuid.UUID(a), inc); code != "42501" {
				t.Errorf("org B writing org A's row: SQLSTATE %q, want 42501", code)
			}
			if code := storetest.OrgExecCode(t, db.AppURL, a, ins, uuid.UUID(a), inc); code != "" {
				t.Errorf("org A's own result: SQLSTATE %q, want none", code)
			}
		})
	}
}

// takeFence takes the alerting lease for a new holder (superuser SQL: a takeover) and returns its
// fence.
func takeFence(t *testing.T, superURL string) core.Fence {
	t.Helper()
	holder := uuid.New()
	tok := storetest.QueryString(t, superURL, `UPDATE job_leases SET holder = $1, fencing = fencing + 1, acquired_at = now(), renewed_at = now(),
		expires_at = now() + interval '1 hour' WHERE job_key = $2 RETURNING fencing::text`, holder, core.JobAlertingLeader)
	n, err := strconv.ParseInt(tok, 10, 64)
	if err != nil {
		t.Fatalf("lease: %q", tok)
	}
	return core.Fence{JobKey: core.JobAlertingLeader, Holder: holder, Token: n}
}

// TestTakeIncidentNumbers (IA-009, #737 §3.4): numbers are taken n at a time, 1 first; a second
// transaction waits for the first to commit and continues after its numbers; n < 1 is an error
// that runs no statement.
func TestTakeIncidentNumbers(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org := core.OrgID(uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
			d, err := Open(itestCtx(t), db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			take := func(n int) (int64, error) {
				var first int64
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					var err error
					first, err = tx.TakeIncidentNumbers(ctx, n)
					return err
				})
				return first, err
			}
			if first, err := take(3); err != nil || first != 1 {
				t.Errorf("Take(3) = %d, %v; want 1", first, err)
			}
			if first, err := take(2); err != nil || first != 4 {
				t.Errorf("Take(2) = %d, %v; want 4", first, err)
			}
			if _, err := take(0); err == nil || !strings.Contains(err.Error(), "store: take incident numbers: n 0") {
				t.Errorf("Take(0) = %v, want the n error", err)
			}
			if next := storetest.QueryInt(t, db.SuperURL, "SELECT next FROM org_sequences WHERE org_id = $1 AND kind = 'incident'", uuid.UUID(org)); next != 6 {
				t.Errorf("next %d after Take(3), Take(2), Take(0); want 6", next)
			}
			// Two concurrent transactions: the second waits for the first's COMMIT.
			taken, release := make(chan int64, 1), make(chan struct{})
			done1 := make(chan error, 1)
			go func() {
				done1 <- d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					first, err := tx.TakeIncidentNumbers(ctx, 3)
					taken <- first
					<-release
					return err
				})
			}()
			first1 := <-taken
			second := make(chan int64, 1)
			go func() {
				first, err := take(2)
				if err != nil {
					t.Errorf("concurrent Take(2): %v", err)
				}
				second <- first
			}()
			select {
			case n := <-second:
				t.Errorf("the second transaction took %d before the first committed", n)
			case <-time.After(300 * time.Millisecond):
			}
			close(release)
			if err := <-done1; err != nil {
				t.Fatal(err)
			}
			if n := <-second; first1 != 6 || n != 9 {
				t.Errorf("concurrent takes %d then %d, want 6 then 9", first1, n)
			}
		})
	}
}

// TestNumbersRollBackWithVisit (IA-009, T16-006): numbers taken by a visit whose fenced
// transaction does not commit are not used up.
func TestNumbersRollBackWithVisit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org := core.OrgID(uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
			d, err := Open(itestCtx(t), db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			f := takeFence(t, db.SuperURL)
			ctx, cancel := context.WithCancel(itestCtx(t))
			err = d.FencedTx(ctx, org, f, func(ctx context.Context, tx *OrgTx) error {
				first, err := tx.TakeIncidentNumbers(ctx, 5)
				if err != nil {
					return err
				}
				now := time.Now().UTC().Truncate(time.Microsecond)
				rows := make([]IncidentRow, 5)
				for i := range rows {
					rows[i] = IncidentRow{ID: uuid.New(), Number: first + int64(i), Title: "I", Severity: "SEV2", Status: IncidentOpen,
						OpenedAt: now, LastOnsetAt: now, LastActivityAt: now}
				}
				if err := tx.UpsertIncidents(ctx, rows, nil, nil); err != nil {
					return err
				}
				cancel() // fenced out: the visit's context ends before COMMIT
				return nil
			})
			cancel()
			if !errors.Is(err, context.Canceled) {
				t.Errorf("FencedTx = %v, want the cancellation", err)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM incidents"); n != 0 {
				t.Errorf("%d incidents after the rolled-back visit, want 0", n)
			}
			var first int64
			if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				var err error
				first, err = tx.TakeIncidentNumbers(ctx, 1)
				return err
			}); err != nil || first != 1 {
				t.Errorf("Take(1) after the rollback = %d, %v; want 1", first, err)
			}
		})
	}
}
