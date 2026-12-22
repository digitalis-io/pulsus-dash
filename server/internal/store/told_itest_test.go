//go:build itest

package store

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// toldRules is the organisation of TestToldAlertsPlan: 2,000 rules with one alert each (the alerting
// capacity target).
const toldRules = 2000

// TestToldAlertsPlan (#783 §8): over 30 days of history of 2,000 rules, one delivered job per rule every
// 4 hours, and a second integration that has only failed for 7 days, the lookup of all 2,000 alerts
// reads both tables by index, never the whole job log. The times are logged, not asserted.
func TestToldAlertsPlan(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			// The statement first: without one there is nothing to seed for.
			org, _ := core.NewOrgID()
			cp := uuid.New()
			start := time.Now().UTC().AddDate(0, 0, -30).Truncate(time.Hour)
			ask := make([]ToldAlert, toldRules)
			for i := range ask {
				ask[i] = ToldAlert{Rule: toldRule(i + 1), LabelsHash: lh8(uint64(i + 1)), RunStart: start}
			}
			rec := &planRecorder{}
			_, _ = (&OrgTx{q: dbgen.New(rec), org: org}).ToldAlerts(itestCtx(t), cp, "hook", ask)
			if rec.sql == "" {
				t.Fatal("ToldAlerts runs no statement")
			}
			db := migrated(t, c)
			storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'told', 'Told')", uuid.UUID(org))
			now := time.Now().UTC()
			for _, p := range []string{"notification_job_log_r13", "alert_notifications_r13"} {
				for k := 1; k <= 2; k++ {
					lo := time.Date(now.Year(), now.Month()-time.Month(k), 1, 0, 0, 0, 0, time.UTC)
					leaf := "public." + p + "_" + lo.Format("2006_01")
					storetest.Exec(t, db.SuperURL, "CREATE TABLE IF NOT EXISTS "+leaf+" PARTITION OF public."+p+" FOR VALUES FROM ('"+lo.Format(time.RFC3339)+
						"') TO ('"+lo.AddDate(0, 1, 0).Format(time.RFC3339)+"')")
					storetest.Exec(t, db.SuperURL, "ALTER TABLE "+leaf+" ENABLE ROW LEVEL SECURITY")
					storetest.Exec(t, db.SuperURL, "ALTER TABLE "+leaf+" OWNER TO pulsus_owner")
				}
			}
			// One job per rule and message: 180 messages in 30 days on the first integration, 42 in the
			// last 7 days on the second, all failed.
			seed := `WITH m AS (SELECT r, s, md5($3 || r || '/' || s)::uuid AS job,
					now() - s * interval '4 hours' - r * interval '1 millisecond' AS at
				FROM generate_series(1, $4::int) r, generate_series(0, $5::int - 1) s),
				log AS (INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid, integration_kind, route_id,
					reason, alerts, truncated, outcome, attempts, frozen_at)
					SELECT $1, 13, at, job, $2, $3, 'webhook', 'default', 'repeat', 1, 0, $6, 1, at FROM m)
				INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
				SELECT $1, 13, at, job, ('00000000-0000-4000-8000-' || lpad(to_hex(r), 12, '0'))::uuid, decode(lpad(to_hex(r), 16, '0'), 'hex'),
					$7::timestamptz, 'firing', 'firing' FROM m`
			storetest.Exec(t, db.SuperURL, seed, uuid.UUID(org), cp, "hook", toldRules, 180, "delivered", start)
			storetest.Exec(t, db.SuperURL, seed, uuid.UUID(org), cp, "hook2", toldRules, 42, "failed", start)
			storetest.Exec(t, db.SuperURL, "ANALYZE notification_job_log")
			storetest.Exec(t, db.SuperURL, "ANALYZE alert_notifications")
			filled := map[string]bool{} // the leaves with rows
			for _, r := range storetest.QueryRows(t, db.SuperURL, `SELECT DISTINCT tableoid::regclass::text FROM notification_job_log
				UNION SELECT DISTINCT tableoid::regclass::text FROM alert_notifications`) {
				filled[r[0]] = true
			}
			d := openApp(t, db)
			for _, x := range []struct {
				uid  string
				told bool
			}{{"hook", true}, {"hook2", false}} {
				r := &planRecorder{}
				_, _ = (&OrgTx{q: dbgen.New(r), org: org}).ToldAlerts(itestCtx(t), cp, x.uid, ask)
				var plan string
				var took []time.Duration
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					if err := tx.tx.QueryRow(ctx, "EXPLAIN (FORMAT JSON) "+r.sql, r.args...).Scan(&plan); err != nil {
						return err
					}
					for range 7 { // past the plan cache's five custom plans
						t0 := time.Now()
						got, err := tx.ToldAlerts(ctx, cp, x.uid, ask)
						if err != nil {
							return err
						}
						took = append(took, time.Since(t0).Round(time.Millisecond))
						for i := range got {
							if got[i] != x.told {
								return fmt.Errorf("alert %d: told %v, want %v", i, got[i], x.told)
							}
						}
					}
					return nil
				})
				if err != nil {
					t.Fatalf("%s: %v", x.uid, err)
				}
				t.Logf("%s: %d alerts looked up in %v", x.uid, toldRules, took)
				checkToldPlan(t, x.uid, plan, filled)
			}
		})
	}
}

var toldTables = regexp.MustCompile(`^(notification_job_log|alert_notifications)_`)

// checkToldPlan fails unless every scan of the two history tables' filled leaves is by index (the planner
// may name a sequential scan for an empty leaf, which costs nothing).
func checkToldPlan(t *testing.T, name, plan string, filled map[string]bool) {
	t.Helper()
	var doc []struct {
		Plan planNode `json:"Plan"`
	}
	if err := json.Unmarshal([]byte(plan), &doc); err != nil || len(doc) != 1 {
		t.Fatalf("%s: plan %s: %v", name, plan, err)
	}
	seen := map[string]int{}
	doc[0].Plan.walk(func(n planNode) {
		if !toldTables.MatchString(n.Relation) || !filled[n.Relation] {
			return
		}
		table := toldTables.FindStringSubmatch(n.Relation)[1]
		seen[table]++
		t.Logf("%s: %s of %s by %s (%s)", name, n.Type, n.Relation, n.Index, n.IndexCond)
		if !strings.HasPrefix(n.Type, "Index") {
			t.Errorf("%s: %s of %s", name, n.Type, n.Relation)
		}
	})
	if len(seen) != 2 {
		t.Errorf("%s: the plan reads %v, want both tables: %s", name, seen, plan)
	}
}

// toldRule is the id of rule n of the seeded history.
func toldRule(n int) uuid.UUID {
	return uuid.MustParse(fmt.Sprintf("00000000-0000-4000-8000-%012x", n))
}
