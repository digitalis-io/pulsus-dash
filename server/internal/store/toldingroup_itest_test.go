//go:build itest

package store

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestToldInGroup (#757 code review r2 #12): an alert was told in a group when a delivered message of that
// group carried it as firing since its run began, whatever another group's messages carried; one condition
// at a time. With Since only messages decided since then count (ADR-0098).
func TestToldInGroup(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org, cp := newOrg(t, db, "org-g"), uuid.New()
			group := sha256.Sum256([]byte("g"))
			run := time.Now().UTC().Add(-3 * time.Hour).Truncate(time.Millisecond)
			type msg struct {
				group, uid, outcome, last, sentAs, state string
				start                                    time.Duration // from the run's start
			}
			var as []ToldAlert
			var want []bool
			var names []string
			or := func(s, def string) string {
				if s == "" {
					return def
				}
				return s
			}
			for i, x := range []struct {
				name  string
				ms    []msg
				told  bool
				since time.Duration // from the run's start; 0: none
			}{
				{"told here", []msg{{}}, true, 0}, {"told in another group", []msg{{group: "h"}}, false, 0}, {"told in both", []msg{{}, {group: "h"}}, true, 0},
				{"told here as no data", []msg{{state: "nodata", start: time.Minute}}, true, 0}, {"never told", nil, false, 0},
				{"told here in an older run", []msg{{start: -time.Minute}}, false, 0}, {"told here as ended", []msg{{sentAs: "resolved"}}, false, 0},
				{"failed here", []msg{{outcome: "failed", last: "failed"}}, false, 0}, {"another integration", []msg{{uid: "other"}}, false, 0},
				// The messages here are decided 2, 3 minutes after the run's start.
				{"told here before a mute", []msg{{}}, false, 2*time.Minute + time.Millisecond}, {"told here by the message at its end", []msg{{}}, true, 2 * time.Minute},
				{"told here before it and since", []msg{{}, {}}, true, 150 * time.Second}, {"told elsewhere since", []msg{{}, {group: "h"}}, false, 150 * time.Second},
				{"failed here since", []msg{{}, {outcome: "failed", last: "failed"}}, false, 150 * time.Second},
			} {
				rule := uuid.New()
				lh := [8]byte{7: byte(i + 1)}
				for k, m := range x.ms {
					at, job, gk := run.Add(time.Duration(k+2)*time.Minute), uuid.New(), sha256.Sum256([]byte(or(m.group, "g")))
					storetest.Exec(t, db.SuperURL, `INSERT INTO notification_job_log VALUES ($1, 13, $2, $3, $4, $5, 'jira', 'r', 'first', 1, 0, $6, 1, $2, $2)`,
						uuid.UUID(org), at, job, cp, or(m.uid, "hook"), or(m.outcome, "delivered"))
					storetest.Exec(t, db.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id, attempt, status, job_id, fencing)
						VALUES ($1, 13, $2, gen_random_uuid(), $3, 'r', '{}', $4, 1, $5, $6, 1)`, uuid.UUID(org), at.Add(time.Second), gk[:], cp, or(m.last, "delivered"), job)
					storetest.Exec(t, db.SuperURL, "INSERT INTO alert_notifications VALUES ($1, 13, $2, $3, $4, $5, $6, $7, $8)", uuid.UUID(org), at, job, rule, lh[:],
						run.Add(m.start), or(m.sentAs, "firing"), or(m.state, "firing"))
				}
				ask := ToldAlert{Rule: rule, LabelsHash: lh, RunStart: run}
				if x.since > 0 {
					ask.Since = run.Add(x.since)
				}
				as, want, names = append(as, ask), append(want, x.told), append(names, x.name)
			}
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				got, err := tx.ToldInGroup(ctx, cp, "hook", group, as)
				for i := range got {
					if got[i] != want[i] {
						t.Errorf("%s: told %v, want %v", names[i], got[i], want[i])
					}
				}
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}

// The size of TestToldInGroupPlan's contact point, and the time that the worker gives the statement
// (newLookupStatement, internal/notify).
const (
	toldElsewhere = 3_000_000
	toldLimit     = 900 * time.Millisecond
)

// TestToldInGroupPlan (#757, at #783's size): 2,000 alerts of as many rules, each told in a group of its own every
// 4 hours for 30 days, are asked of the one group that they have just joined: the longest walk, since none of
// 360,000 messages is that group's. A second integration's group has told all 2,000 in each of 180 messages. 100
// more groups have sent 3 million messages in these days (#851), about one every minute and a half each. The alerts'
// rows are read by index, and of the attempts only the group's own. The fastest run is within the worker's limit.
func TestToldInGroupPlan(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org, _ := core.NewOrgID()
			cp := uuid.New()
			start := time.Now().UTC().AddDate(0, 0, -30).Truncate(time.Hour)
			storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'told', 'Told')", uuid.UUID(org))
			now := time.Now().UTC()
			for _, p := range []string{"notification_job_log_r13", "alert_notifications_r13", "notification_deliveries_r13"} {
				for k := 1; k <= 2; k++ {
					lo := time.Date(now.Year(), now.Month()-time.Month(k), 1, 0, 0, 0, 0, time.UTC)
					leaf := "public." + p + "_" + lo.Format("2006_01")
					storetest.Exec(t, db.SuperURL, "CREATE TABLE IF NOT EXISTS "+leaf+" PARTITION OF public."+p+" FOR VALUES FROM ('"+lo.Format(time.RFC3339)+
						"') TO ('"+lo.AddDate(0, 1, 0).Format(time.RFC3339)+"')")
					storetest.Exec(t, db.SuperURL, "ALTER TABLE "+leaf+" ENABLE ROW LEVEL SECURITY")
					storetest.Exec(t, db.SuperURL, "ALTER TABLE "+leaf+" OWNER TO pulsus_owner")
				}
			}
			here, joined := sha256.Sum256([]byte("here")), sha256.Sum256([]byte("joined"))
			storetest.Exec(t, db.SuperURL, `WITH m AS (SELECT r, s, md5(r || '/' || s)::uuid AS job, now() - s * interval '4 hours' - r * interval '1 millisecond' AS at
					FROM generate_series(1, $4::int) r, generate_series(0, 179) s),
				log AS (INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid, integration_kind, route_id, reason, alerts,
					truncated, outcome, attempts, frozen_at) SELECT $1, 13, at, job, $2, 'hook', 'jira', 'default', 'repeat', 1, 0, 'delivered', 1, at FROM m),
				sent AS (INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id, attempt, status, job_id, fencing)
					SELECT $1, 13, at, md5('d' || r || '/' || s)::uuid, sha256(convert_to('g' || r, 'UTF8')), 'default', '{}', $2, 1, 'delivered', job, 1 FROM m)
				INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
				SELECT $1, 13, at, job, ('00000000-0000-4000-8000-' || lpad(to_hex(r), 12, '0'))::uuid, decode(lpad(to_hex(r), 16, '0'), 'hex'),
					$3::timestamptz, 'firing', 'firing' FROM m`, uuid.UUID(org), cp, start, toldRules)
			storetest.Exec(t, db.SuperURL, `WITH m AS (SELECT s, md5('b' || s)::uuid AS job, now() - s * interval '4 hours' - interval '1 minute' AS at FROM generate_series(0, 179) s),
				log AS (INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid, integration_kind, route_id, reason, alerts,
					truncated, outcome, attempts, frozen_at) SELECT $1, 13, at, job, $2, 'hook2', 'jira', 'default', 'repeat', $4::int, 0, 'delivered', 1, at FROM m),
				sent AS (INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id, attempt, status, job_id, fencing)
					SELECT $1, 13, at, md5('e' || s)::uuid, $5, 'default', '{}', $2, 1, 'delivered', job, 1 FROM m)
				INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
				SELECT $1, 13, at, job, ('00000000-0000-4000-8000-' || lpad(to_hex(r), 12, '0'))::uuid, decode(lpad(to_hex(r), 16, '0'), 'hex'),
					$3::timestamptz, 'firing', 'firing' FROM m, generate_series(1, $4::int) r`, uuid.UUID(org), cp, start, toldRules, here[:])
			// The trigger only copies a job's flag, and these have no job.
			storetest.Exec(t, db.SuperURL, "ALTER TABLE notification_deliveries DISABLE TRIGGER notification_deliveries_template_fallback")
			// In parts: each statement has a limit of its own.
			for part := range 6 {
				storetest.Exec(t, db.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id, attempt, status, job_id, fencing)
					SELECT $1, 13, now() - s * (interval '30 days' / $3::int), gen_random_uuid(), k.keys[1 + s % 100], 'default', '{}', $2, 1, 'delivered', gen_random_uuid(), 1
					FROM generate_series($4::int, $4::int + $3::int / 6 - 1) s, (SELECT array_agg(sha256(convert_to('busy' || i, 'UTF8'))) AS keys FROM generate_series(1, 100) i) k`,
					uuid.UUID(org), cp, toldElsewhere, part*toldElsewhere/6)
			}
			for _, x := range []string{"notification_job_log", "alert_notifications", "notification_deliveries"} {
				storetest.Exec(t, db.SuperURL, "ANALYZE "+x)
			}
			filled := map[string]bool{} // the leaves with rows
			for _, r := range storetest.QueryRows(t, db.SuperURL, "SELECT DISTINCT tableoid::regclass::text FROM alert_notifications") {
				filled[r[0]] = true
			}
			ask := make([]ToldAlert, toldRules)
			for i := range ask {
				ask[i] = ToldAlert{Rule: toldRule(i + 1), LabelsHash: lh8(uint64(i + 1)), RunStart: start}
			}
			d := openApp(t, db)
			for name, x := range map[string]struct {
				uid   string
				group [32]byte
				told  bool
			}{"told here": {"hook2", here, true}, "just joined": {"hook", joined, false}} {
				r := &planRecorder{}
				_, _ = (&OrgTx{q: dbgen.New(r), org: org}).ToldInGroup(itestCtx(t), cp, x.uid, x.group, ask)
				if r.sql == "" {
					t.Fatal("ToldInGroup runs no statement")
				}
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					// A busy server has no parallel worker to spare.
					if err := tx.ExecForTest(ctx, "SET LOCAL max_parallel_workers_per_gather = 0"); err != nil {
						return err
					}
					var plan string
					if err := tx.tx.QueryRow(ctx, "EXPLAIN (FORMAT JSON) "+r.sql, r.args...).Scan(&plan); err != nil {
						return err
					}
					var took []time.Duration
					for range 7 { // past the plan cache's five custom plans
						t0 := time.Now()
						got, err := tx.ToldInGroup(ctx, cp, x.uid, x.group, ask)
						if err != nil {
							return err
						}
						took = append(took, time.Since(t0).Round(time.Millisecond))
						for i := range got {
							if got[i] != x.told {
								t.Fatalf("%s: alert %d told %v", name, i, got[i])
							}
						}
					}
					t.Logf("%s: %d alerts looked up in %v", name, toldRules, took)
					if best := slices.Min(took); best > toldLimit {
						t.Errorf("%s: the fastest of %d lookups took %v, over the worker's limit of %v", name, len(took), best, toldLimit)
					}
					checkGroupPlan(t, name, plan, filled)
					return nil
				})
				if err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

// checkGroupPlan fails when the plan reads a filled leaf of alert_notifications as a whole: that would be once for
// each alert. Of the attempts, it reads the group's own by index, once.
func checkGroupPlan(t *testing.T, name, plan string, filled map[string]bool) {
	t.Helper()
	var doc []struct {
		Plan planNode `json:"Plan"`
	}
	if err := json.Unmarshal([]byte(plan), &doc); err != nil || len(doc) != 1 {
		t.Fatalf("%s: plan %s: %v", name, plan, err)
	}
	seen := map[string]bool{}
	doc[0].Plan.walk(func(n planNode) {
		if n.Relation == "" {
			return
		}
		seen[n.Relation] = true
		if strings.HasPrefix(n.Relation, "alert_notifications") && filled[n.Relation] && !strings.HasPrefix(n.Type, "Index") {
			t.Errorf("%s: %s of %s", name, n.Type, n.Relation)
		}
		month, attempts := strings.CutPrefix(n.Relation, "notification_deliveries")
		if !attempts || !filled["alert_notifications"+month] {
			return
		}
		own := false // a bitmap scan's condition is its child's
		n.walk(func(x planNode) { own = own || strings.Contains(x.IndexCond, "group_key") })
		if !own {
			t.Errorf("%s: %s of %s reads other groups' attempts", name, n.Type, n.Relation)
		}
	})
	if len(seen) == 0 {
		t.Errorf("%s: the plan reads no table: %s", name, plan)
	}
}
