//go:build itest

package store

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// countTracer counts the statements a connection runs.
type countTracer struct{ n atomic.Int64 }

func (c *countTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	c.n.Add(1)
	return ctx
}

func (c *countTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// TestRouteSnapshotOneStatement (#601 r5 #3, code review r1 #1): the route revision, the default
// contact point and the rule's head (notify, notify_revision) are read in exactly one statement,
// so one snapshot.
func TestRouteSnapshotOneStatement(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org := newOrg(t, db, "org-a")
			cfg, err := pgxpool.ParseConfig(db.AppURL)
			if err != nil {
				t.Fatal(err)
			}
			tr := &countTracer{}
			cfg.ConnConfig.Tracer = tr
			pool, err := pgxpool.NewWithConfig(itestCtx(t), cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer pool.Close()
			d := &Db{pool: pool}
			seedContactPoint(t, openApp(t, db), org, "cp-a")
			storetest.Exec(t, db.SuperURL, "UPDATE contact_points SET is_default = true")
			rule := insertRule(t, db, org, "r-1")
			storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
				VALUES ($1, $2, 1, '{"title":"r-1","severity":"SEV2","notify":false}', 1, sha256('x'::bytea), 'local', 'ui')`, uuid.UUID(org), rule)
			var got RouteSnapshot
			var stmts int64
			err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				before := tr.n.Load()
				var err error
				got, err = tx.RouteSnapshot(ctx, rule)
				stmts = tr.n.Load() - before
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			if stmts != 1 {
				t.Errorf("RouteSnapshot ran %d statements, want 1", stmts)
			}
			if !got.Found || got.Name != "cp-a" || got.Revision < 1 {
				t.Errorf("snapshot %+v, want cp-a with a revision", got)
			}
			if r := got.Rule; !r.Found || r.UID != "r-1" || r.Notify || r.Severity != "SEV2" {
				t.Errorf("snapshot rule %+v, want r-1 with notify false", r)
			}
		})
	}
}

// frozen is one frozen notification job of the told-alert tests: its contact point, integration and
// reason, the status it ends in ("" still pending) and the alert its body carried.
type frozen struct {
	cp          uuid.UUID
	integration string // "" hook
	reason      string // "" first
	status      string
	member      FrozenMember
}

// freezeJob enqueues, freezes and finishes j for org; name is unique per job.
func freezeJob(t *testing.T, d *Db, org core.OrgID, name string, j frozen) {
	t.Helper()
	nj := newJob(j.cp, org.String()+name)
	if j.integration != "" {
		nj.IntegrationUID = j.integration
	}
	if j.reason == "" {
		j.reason = "first"
	}
	err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		if _, err := tx.EnqueueDeliveryJobs(ctx, []NewDeliveryJob{nj}); err != nil {
			return err
		}
		if err := tx.FreezeMembership(ctx, nj.ID, FrozenJob{IntegrationKind: "webhook", RouteID: "default", Reason: j.reason, Alerts: 1,
			Members: []FrozenMember{j.member}}); err != nil || j.status == "" {
			return err
		}
		return tx.ExecForTest(ctx, "UPDATE delivery_jobs SET status = $2, attempt = 1, done_at = now() WHERE id = $1", nj.ID, j.status)
	})
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

// TestToldAlerts (#783 §3): an alert was told to an integration when a delivered body of it, a digest's
// too, carried the alert as firing since its run began; nothing else tells it, another organisation's
// history least of all.
func TestToldAlerts(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			a, b := newOrg(t, db, "org-a"), newOrg(t, db, "org-b")
			cp, cp2, cpB := seedContactPoint(t, d, a, "cp-1"), seedContactPoint(t, d, a, "cp-2"), seedContactPoint(t, d, b, "cp-1")
			rule, start := uuid.New(), time.Now().UTC().Add(-time.Hour).Truncate(time.Microsecond)
			type step struct {
				org core.OrgID
				j   frozen
			}
			own := func(j frozen) []step { return []step{{a, j}} }
			cases := []struct {
				name string
				jobs []step
				want bool
			}{
				{"delivered", own(frozen{cp: cp, status: "delivered"}), true},
				{"failed", own(frozen{cp: cp, status: "failed"}), false},
				{"expired", own(frozen{cp: cp, status: "expired"}), false},
				{"retrying", own(frozen{cp: cp}), false},
				{"sent as resolved", own(frozen{cp: cp, status: "delivered", member: FrozenMember{SentAs: "resolved"}}), false},
				{"another integration", own(frozen{cp: cp, integration: "hook2", status: "delivered"}), false},
				{"another contact point", own(frozen{cp: cp2, status: "delivered"}), false},
				{"an earlier run", own(frozen{cp: cp, status: "delivered", member: FrozenMember{StartsAt: start.Add(-time.Minute)}}), false},
				{"another state of this run", own(frozen{cp: cp, status: "delivered", member: FrozenMember{StartsAt: start.Add(time.Minute), AlertState: "nodata"}}), true},
				{"a digest", own(frozen{cp: cp, reason: "digest", status: "delivered"}), true},
				{"delivered, then failed", append(own(frozen{cp: cp, status: "delivered"}), own(frozen{cp: cp, status: "failed"})...), true},
				{"another organisation", []step{{b, frozen{cp: cpB, status: "delivered"}}}, false},
				{"never sent", nil, false},
			}
			var ask []ToldAlert
			for i, x := range cases {
				lh := [8]byte{7: byte(i + 1)}
				ask = append(ask, ToldAlert{Rule: rule, LabelsHash: lh, RunStart: start})
				for k, s := range x.jobs {
					m := s.j.member
					m.Rule, m.LabelsHash = rule, lh
					if m.StartsAt.IsZero() {
						m.StartsAt = start
					}
					if m.SentAs == "" {
						m.SentAs = "firing"
					}
					if m.AlertState == "" {
						m.AlertState = "firing"
					}
					s.j.member = m
					freezeJob(t, d, s.org, fmt.Sprintf("/%d/%d", i, k), s.j)
				}
			}
			told := func(org core.OrgID, cp uuid.UUID, as []ToldAlert) []bool {
				var got []bool
				if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					var err error
					got, err = tx.ToldAlerts(ctx, cp, "hook", as)
					return err
				}); err != nil {
					t.Fatal(err)
				}
				if len(got) != len(as) {
					t.Fatalf("%d answers for %d alerts", len(got), len(as))
				}
				return got
			}
			for i, got := range told(a, cp, ask) {
				if got != cases[i].want {
					t.Errorf("%s: told %v, want %v", cases[i].name, got, cases[i].want)
				}
			}
			// The organisation's own transaction: B, naming A's contact point, sees none of A's history.
			for i, got := range told(b, cp, ask) {
				if got {
					t.Errorf("organisation B reads A's history: %s", cases[i].name)
				}
			}
			if got := told(a, cp, nil); len(got) != 0 {
				t.Errorf("no alerts: %v", got)
			}
		})
	}
}
