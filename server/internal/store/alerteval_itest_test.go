//go:build itest

package store

import (
	"context"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// insertRule inserts a live rule head of org in its root folder, as the superuser.
func insertRule(t *testing.T, db *storetest.TestDB, org core.OrgID, uid string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	storetest.Exec(t, db.SuperURL, `INSERT INTO folders (org_id, id, uid, title, path) SELECT $1, gen_random_uuid(), 'root', 'root', '/'
		WHERE NOT EXISTS (SELECT 1 FROM folders WHERE org_id = $1)`, uuid.UUID(org))
	storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
		SELECT $1, $2, $3, f.id, $2, $3, 'threshold', 1, 1, 7 FROM folders f WHERE f.org_id = $1 LIMIT 1`, uuid.UUID(org), id, uid)
	return id
}

func newOrg(t *testing.T, db *storetest.TestDB, slug string) core.OrgID {
	t.Helper()
	org, _ := core.NewOrgID()
	storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $2)", uuid.UUID(org), slug)
	return org
}

// TestRulesForEvalAcrossOrgs: the definer lists the live rules of every organisation to the app
// role, which still sees no rule outside an organisation-bound transaction (plan #569 §3.1).
func TestRulesForEvalAcrossOrgs(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			a1, a2 := insertRule(t, db, a, "a-1"), insertRule(t, db, a, "a-2")
			b1, b2 := insertRule(t, db, b, "b-1"), insertRule(t, db, b, "b-2")
			storetest.Exec(t, db.SuperURL, "UPDATE alert_rules SET deleted_at = now() WHERE id = $1", a2)
			storetest.Exec(t, db.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", b2)
			at := time.Date(2026, 12, 2, 10, 0, 7, 0, time.UTC)
			storetest.Exec(t, db.SuperURL, "UPDATE alert_rules SET last_eval_at = $2 WHERE id = $1", b1, at)
			d := openApp(t, db)
			refs, err := d.RulesForEval(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			got := map[uuid.UUID]core.EvalRuleRef{}
			for _, r := range refs {
				got[r.ID] = r
			}
			if len(got) != 3 {
				t.Fatalf("%d refs, want 3 (a-1, b-1, b-2): %+v", len(got), refs)
			}
			if r, ok := got[a1]; !ok || r.Org != a || r.UID != "a-1" || r.Version != 1 || r.Paused || r.OwnerSA != a1 || r.OwnerTeam != nil || !r.LastEval.IsZero() {
				t.Errorf("a-1 ref %+v", r)
			}
			if r := got[b1]; r.Org != b || !r.LastEval.Equal(at) {
				t.Errorf("b-1 ref %+v, want org b and last_eval_at %v", r, at)
			}
			if r := got[b2]; !r.Paused {
				t.Errorf("b-2 ref %+v, want paused", r)
			}
			if _, ok := got[a2]; ok {
				t.Error("the deleted rule is listed")
			}
			if n := storetest.QueryInt(t, db.AppURL, "SELECT count(*) FROM alert_rules"); n != 0 {
				t.Errorf("a plain SELECT as the app role sees %d rules, want 0", n)
			}
		})
	}
}

func evalBatch(rule uuid.UUID, at time.Time) core.EvalBatch {
	lh := [8]byte{1, 2, 3, 4, 5, 6, 7, 8}
	from := "normal"
	return core.EvalBatch{Fencing: 7,
		Marks:   []core.EvalMark{{Rule: rule, At: at, Status: "ok"}},
		Upserts: []core.InstanceRow{{Rule: rule, LabelsHash: lh, Labels: []byte(`{"job":"a"}`), State: "firing", StateSince: at, ActiveAt: &at, LastEvalAt: &at, FiredAt: &at, LastValue: new(float64), Flags: 8, FlapRing: []time.Time{at}, EvalState: []byte(`{"state":"firing"}`), HistorySince: at}},
		Transitions: []core.TransitionRow{{At: at, ID: uuid.New(), Rule: rule, RuleVersion: 1, LabelsHash: lh, Kind: "state", From: &from, To: "firing", FromSince: at.Add(-time.Minute),
			Severity: "SEV2", Binding: uuid.New(), Labels: []byte(`{"job":"a"}`), DataStatus: "ok"}},
		Events: []core.EventRow{{Rule: rule, LabelsHash: lh, Kind: "transition", IdemKey: [32]byte{9}, Body: []byte(`{"v":1}`)}},
		Stats:  []core.EvalStat{{Rule: rule, Hour: at.Truncate(time.Hour), DurMs: 12, Missed: &core.MissedRange{First: at.Add(-2 * time.Minute), Last: at.Add(-time.Minute), N: 2, Reason: core.MissedNotRun}}},
	}
}

// countIn counts rows of table in a transaction bound to org.
func countIn(t *testing.T, d *Db, org core.OrgID, table string) int64 {
	t.Helper()
	var n int64
	err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		return tx.tx.QueryRow(ctx, "SELECT count(*) FROM "+table).Scan(&n)
	})
	if err != nil {
		t.Fatalf("%s: %v", table, err)
	}
	return n
}

// TestEvalBatchRLS: the evaluator's rows of one organisation are invisible to another (T11-003);
// a batch committed twice writes nothing more (plan #569 §3.3).
func TestEvalBatchRLS(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			rule := insertRule(t, db, a, "a-1")
			d := openApp(t, db)
			at := time.Now().UTC().Truncate(time.Millisecond)
			for i := range 2 {
				err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
					_, _, _, err := tx.WriteEvalBatch(ctx, evalBatch(rule, at))
					return err
				})
				if err != nil {
					t.Fatalf("write %d: %v", i+1, err)
				}
			}
			for _, table := range []string{"alert_instances", "alert_transitions", "alert_events", "rule_eval_stats"} {
				if n := countIn(t, d, a, table); n != 1 {
					t.Errorf("org A sees %d rows of %s, want 1 (written once)", n, table)
				}
				if n := countIn(t, d, b, table); n != 0 {
					t.Errorf("org B sees %d rows of %s, want 0", n, table)
				}
			}
			if s := storetest.QueryString(t, db.SuperURL, "SELECT missed_ranges::text FROM rule_eval_stats"); s == "[]" || s == "" {
				t.Errorf("missed_ranges %q, want the range", s)
			}
		})
	}
}

// TestMarkAfterAWait: a mark that waited for a write of its rule sees what that wrote (#682, #883): after a
// restore, which moves the epoch, it stays where it was; after any other write it moves.
func TestMarkAfterAWait(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			a := newOrg(t, db, "org-a")
			d := openApp(t, db)
			for i, tc := range []struct {
				uid, set string
				stale    int
			}{{"saved", "etag = etag + 1", 0}, {"restored", "eval_epoch = eval_epoch + 1", 1}} {
				rule := insertRule(t, db, a, tc.uid)
				commit := storetest.InTx(t, db.SuperURL, "UPDATE alert_rules SET "+tc.set+" WHERE id = $1", rule)
				type out struct {
					stale []uuid.UUID
					err   error
				}
				done := make(chan out, 1)
				go func() {
					var o out
					o.err = d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) (err error) {
						_, _, o.stale, err = tx.WriteEvalBatch(ctx, evalBatch(rule, time.Now().UTC().Truncate(time.Millisecond)))
						return err
					})
					done <- o
				}()
				for storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") == 0 {
					if t.Context().Err() != nil || len(done) > 0 {
						t.Fatalf("%s: the mark never waited", tc.uid)
					}
					time.Sleep(5 * time.Millisecond)
				}
				commit()
				if o := <-done; o.err != nil || len(o.stale) != tc.stale {
					t.Errorf("%s: stale %v (%v), want %d", tc.uid, o.stale, o.err, tc.stale)
				}
				if n := countIn(t, d, a, "alert_instances"); n != 1 {
					t.Errorf("after rule %d (%s): %d instances, want only the saved rule's", i, tc.uid, n)
				}
			}
		})
	}
}

// TestAckColumnsKept: a leader upsert never writes the API's ack columns (T16 §4.3).
func TestAckColumnsKept(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			a := newOrg(t, db, "org-a")
			rule := insertRule(t, db, a, "a-1")
			d := openApp(t, db)
			at := time.Now().UTC().Truncate(time.Millisecond)
			write := func(b core.EvalBatch) {
				t.Helper()
				if err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
					_, _, _, err := tx.WriteEvalBatch(ctx, b)
					return err
				}); err != nil {
					t.Fatal(err)
				}
			}
			write(evalBatch(rule, at))
			acker := uuid.New()
			storetest.OrgExec(t, db.OwnerURL, a, "UPDATE alert_instances SET flags = flags | 1, acked_by = $1, acked_at = now()", acker)
			ackedAt := storetest.QueryString(t, db.SuperURL, "SELECT acked_at::text FROM alert_instances")
			b := evalBatch(rule, at.Add(time.Minute))
			b.Upserts[0].State, b.Upserts[0].Flags = "resolved", 0
			write(b)
			r := storetest.QueryRows(t, db.SuperURL, "SELECT state, flags::text, acked_by::text, acked_at::text FROM alert_instances")
			if len(r) != 1 || r[0][0] != "resolved" || r[0][1] != "1" || r[0][2] != acker.String() || r[0][3] != ackedAt {
				t.Errorf("row %v, want resolved with bit 0, acked_by %s and acked_at %s kept", r, acker, ackedAt)
			}
		})
	}
}

// TestOwnerRoleReadsNoOtherOrg: no policy reads alert_rules across organisations. A distinct login
// role that SET ROLEs to pulsus_owner sees no rule and no organisation without an organisation
// bound, and only its own once bound; rules_for_eval still lists every organisation's rules
// (code review r1 #1).
func TestOwnerRoleReadsNoOtherOrg(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			insertRule(t, db, a, "a-1")
			insertRule(t, db, b, "b-1")
			role := "itest_login_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
			storetest.Exec(t, db.SuperURL, "CREATE ROLE "+role+" LOGIN")
			t.Cleanup(func() { storetest.Exec(t, c.SuperURL, "DROP ROLE IF EXISTS "+role) })
			storetest.Exec(t, db.SuperURL, "GRANT pulsus_owner TO "+role)
			u, err := url.Parse(db.SuperURL)
			if err != nil {
				t.Fatal(err)
			}
			u.User = url.User(role)
			conn, err := pgx.Connect(itestCtx(t), u.String())
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conn.Close(context.Background()) }()
			count := func(sql string) int64 {
				t.Helper()
				var n int64
				if err := conn.QueryRow(itestCtx(t), sql).Scan(&n); err != nil {
					t.Fatalf("%s: %v", sql, err)
				}
				return n
			}
			if _, err := conn.Exec(itestCtx(t), "SET ROLE pulsus_owner"); err != nil {
				t.Fatal(err)
			}
			if n := count("SELECT count(*) FROM alert_rules"); n != 0 {
				t.Errorf("SET ROLE pulsus_owner with no organisation sees %d rules, want 0", n)
			}
			if n := count("SELECT count(*) FROM orgs"); n != 0 {
				t.Errorf("SET ROLE pulsus_owner with no organisation sees %d organisations, want 0", n)
			}
			if _, err := conn.Exec(itestCtx(t), "SELECT set_config('pulsus.org_id', $1, false)", uuid.UUID(a).String()); err != nil {
				t.Fatal(err)
			}
			if n := count("SELECT count(*) FROM alert_rules"); n != 1 {
				t.Errorf("SET ROLE pulsus_owner bound to org A sees %d rules, want A's 1", n)
			}
			if n := count("SELECT count(*) FROM alert_rules WHERE uid = 'b-1'"); n != 0 {
				t.Error("SET ROLE pulsus_owner bound to org A sees org B's rule")
			}
			// The definer restores the caller's organisation and lists both.
			var all int64
			if err := conn.QueryRow(itestCtx(t), "SELECT count(*) FROM public.rules_for_eval(1, 0)").Scan(&all); err != nil {
				t.Fatal(err)
			}
			if all != 2 {
				t.Errorf("rules_for_eval as the owner role lists %d rules, want 2", all)
			}
			if got := count("SELECT count(*) FROM alert_rules"); got != 1 {
				t.Errorf("after rules_for_eval the session sees %d rules, want org A's 1 (binding restored)", got)
			}
			refs, err := openApp(t, db).RulesForEval(itestCtx(t))
			if err != nil || len(refs) != 2 {
				t.Errorf("RulesForEval as the app = %d refs, %v; want 2", len(refs), err)
			}
		})
	}
}
