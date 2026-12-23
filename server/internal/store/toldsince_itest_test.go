//go:build itest

package store

import (
	"context"
	"crypto/sha256"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestToldSince (#789 §2, §3): which messages of the history tell a digest's alert, one condition at a time. The digest
// says of alert i that it fires, or that it ended, since S, and was collected an hour ago.
func TestToldSince(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org, other := newOrg(t, db, "org-t"), newOrg(t, db, "org-t2")
			cp := seedContactPoint(t, d, org, "cp")
			group := sha256.Sum256([]byte("g"))
			now := time.Now().UTC().Truncate(time.Millisecond)
			start, collected := now.Add(-3*time.Hour), now.Add(-time.Hour)
			// msg is a message of the history that names the alert lh; the zero value of a field is what counts.
			type msg struct {
				org                       uuid.UUID
				cp                        uuid.UUID
				uid, outcome, last, state string
				group                     string
				at                        time.Duration // from the collection; 0: a minute later
				start                     time.Duration // from S
				ended                     bool
				alerts                    int
			}
			type tcase struct {
				name  string
				ended bool // what the digest says
				m     msg
				want  bool
			}
			cases := []tcase{
				{"told again", false, msg{}, true},
				{"its end was told", false, msg{ended: true}, true},
				{"fired again later", false, msg{start: time.Minute}, true},
				{"only an older run was told", false, msg{start: -time.Minute, ended: true}, false},
				{"the end was told", true, msg{ended: true}, true},
				{"an end nobody told", true, msg{}, false},
				{"ended, and fired again", true, msg{start: time.Minute}, true},
				{"ended, and a later run ended", true, msg{start: time.Minute, ended: true}, true},
				{"queued before", false, msg{at: -time.Minute}, false},
				{"another state", false, msg{state: "nodata"}, false},
				{"failed", false, msg{outcome: "failed", last: "failed"}, false},
				{"expired", false, msg{outcome: "expired", last: "expired"}, false},
				{"being retried", false, msg{outcome: "retrying", last: "retrying"}, false},
				{"outcome unknown", false, msg{outcome: "retrying", last: "unknown"}, false},
				{"no delivered attempt", false, msg{last: "unknown"}, false},
				{"another integration", false, msg{uid: "other"}, false},
				{"another contact point", false, msg{cp: uuid.New()}, false},
				{"another group", false, msg{group: "h"}, false},
				{"another organisation", false, msg{org: uuid.UUID(other)}, false},
				{"ten alerts", false, msg{alerts: 10}, true},
				{"eleven alerts", false, msg{alerts: 11}, false},
			}
			rule := uuid.New()
			as := make([]CollectedAlert, 0, len(cases)+1)
			want := make([]bool, 0, len(cases)+1)
			or := func(s, def string) string {
				if s == "" {
					return def
				}
				return s
			}
			for i, tc := range cases {
				lh := [8]byte{7: byte(i + 1)}
				m, job := tc.m, uuid.New()
				if m.org == uuid.Nil {
					m.org = uuid.UUID(org)
				}
				if m.cp == uuid.Nil {
					m.cp = cp
				}
				if m.at == 0 {
					m.at = time.Minute
				}
				at, sentAs := collected.Add(m.at), "firing"
				if m.ended {
					sentAs = "resolved"
				}
				gk := sha256.Sum256([]byte(or(m.group, "g")))
				storetest.Exec(t, db.SuperURL, `INSERT INTO notification_job_log VALUES ($1, 13, $2, $3, $4, $5, 'email', 'r', 'first', $6, 0, $7, 1, $2, $2)`,
					m.org, at, job, m.cp, or(m.uid, "hook"), max(m.alerts, 1), or(m.outcome, "delivered"))
				storetest.Exec(t, db.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id, attempt, status, job_id, fencing)
					VALUES ($1, 13, $2, gen_random_uuid(), $3, 'r', '{}', $4, 1, $5, $6, 1)`, m.org, at, gk[:], m.cp, or(m.last, "delivered"), job)
				storetest.Exec(t, db.SuperURL, "INSERT INTO alert_notifications VALUES ($1, 13, $2, $3, $4, $5, $6, $7, $8)", m.org, at, job, rule, lh[:],
					start.Add(m.start), sentAs, or(m.state, "firing"))
				as = append(as, CollectedAlert{Rule: rule, LabelsHash: lh, State: "firing", StartsAt: start, Ended: tc.ended, Group: group, Since: collected})
				want = append(want, tc.want)
			}
			// The first case's alert under another rule: equal labels, but another alert.
			twin := as[0]
			twin.Rule = uuid.New()
			as, want = append(as, twin), append(want, false)
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				got, err := tx.ToldSince(ctx, cp, "hook", 10, as)
				if err != nil {
					return err
				}
				for i := range want {
					if got[i] != want[i] {
						name := "equal labels in another rule"
						if i < len(cases) {
							name = cases[i].name
						}
						t.Errorf("%s: told %v, want %v", name, got[i], want[i])
					}
				}
				if none, err := tx.ToldSince(ctx, cp, "hook", 10, nil); err != nil || len(none) != 0 {
					t.Errorf("no alerts: %v, %v", none, err)
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Contains(want, true) {
				t.Fatal("no case is told")
			}
		})
	}
}

// TestContactPointChangeTime (#789 code review r2 #2): a save's updated_at is the time of its write, when it has the row, not
// of its start: a job that was queued in between went to the old settings, and is older than the change.
func TestContactPointChangeTime(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-c")
			cp := seedContactPoint(t, d, org, "cp")
			for _, tc := range []struct {
				name  string
				write func(ctx context.Context, tx *OrgTx, r ContactPointRow) error
			}{
				{"save", func(ctx context.Context, tx *OrgTx, r ContactPointRow) error { return tx.UpdateContactPoint(ctx, r) }},
				{"restore", func(ctx context.Context, tx *OrgTx, r ContactPointRow) error { return tx.RestoreContactPoint(ctx, r) }},
			} {
				var row ContactPointRow
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					var err error
					row, err = tx.ContactPointByID(ctx, cp)
					return err
				})
				if err != nil {
					t.Fatal(err)
				}
				if tc.name == "restore" {
					storetest.Exec(t, db.SuperURL, "UPDATE contact_points SET deleted_at = now() WHERE id = $1", cp)
				}
				var queued time.Time
				err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					if _, err := tx.ClockNow(ctx); err != nil { // the save has started
						return err
					}
					var err error
					if queued, err = tx.ClockNow(ctx); err != nil {
						return err
					}
					return tc.write(ctx, tx, row)
				})
				if err != nil {
					t.Fatalf("%s: %v", tc.name, err)
				}
				if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM contact_points WHERE id = $1 AND updated_at > $2 AND deleted_at IS NULL", cp, queued); n != 1 {
					t.Errorf("%s: updated_at is before a job that was queued before the write", tc.name)
				}
			}
		})
	}
}
