//go:build itest

package retention

import (
	"context"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestSetRetentionAudited (T11-009): the same class writes nothing; a change is audited, creates
// the class's parents before it commits, and reads back converging.
func TestSetRetentionAudited(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			a := h.org(t, "org-a")
			if h.set(t, a, core.RetentionAlertHistory, 13) || len(h.audits(t, a, "retention_policy.update")) != 0 {
				t.Fatal("Set(13) on the default changed or audited")
			}
			if !h.set(t, a, core.RetentionAlertHistory, 6) {
				t.Fatal("Set(6) unchanged")
			}
			if got := h.audits(t, a, "retention_policy.update"); len(got) != 1 || got[0] != `{"to": 6, "from": 13}` {
				t.Errorf("audits %q, want one {from 13, to 6}", got)
			}
			for _, p := range []string{"alert_transitions_r6", "notification_deliveries_r6", "notification_job_log_r6", "alert_notifications_r6"} {
				if !h.exists(t, p) {
					t.Errorf("%s missing after the change", p)
				}
			}
			ps, err := h.svc.Get(itestCtx(t), rc(a))
			if err != nil {
				t.Fatal(err)
			}
			if len(ps) != 3 || ps[0].Domain != core.RetentionAlertHistory || ps[0].Class != 6 || !ps[0].Converging || ps[0].ChangedAt == nil ||
				ps[1].Domain != core.RetentionEvalHealth || ps[1].Class != 30 || ps[1].Converging || ps[1].ChangedAt != nil ||
				ps[2].Domain != core.RetentionAudit || ps[2].Class != 13 || ps[2].Converging || ps[2].ChangedAt != nil {
				t.Errorf("Get = %+v, want alert_history 6 converging eval_health 30 and audit 13 by default", ps)
			}
			if d := ps[0].Floor.Sub(monthsAgo(6)).Abs(); d > 5*time.Second {
				t.Errorf("floor %v, want now − 6 months", ps[0].Floor)
			}
		})
	}
}

// TestConvergeAuditsOnce (T11-010): two concurrent runs mark the change converged once.
func TestConvergeAuditsOnce(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			a := h.org(t, "org-a")
			h.set(t, a, core.RetentionAlertHistory, 6)
			var wg sync.WaitGroup
			for range 2 {
				wg.Go(func() {
					if _, err := h.svc.Converge(context.Background()); err != nil {
						t.Error(err)
					}
				})
			}
			wg.Wait()
			if got := h.audits(t, a, "retention_policy.converge"); len(got) != 1 {
				t.Errorf("%d converge audits, want 1: %q", len(got), got)
			}
		})
	}
}

// TestConvergeFairness (T11-010): one round with batch 1 and quota 2 visits every pair: A's 10
// rows do not starve B, which converges.
func TestConvergeFairness(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			h.svc.batch, h.svc.jobBatch, h.svc.quota = 1, 1, 2
			a, b := h.org(t, "org-a"), h.org(t, "org-b")
			for range 10 {
				h.transition(t, a, 13, time.Now().Add(-time.Hour))
			}
			h.transition(t, b, 13, time.Now().Add(-time.Hour))
			h.set(t, a, core.RetentionAlertHistory, 6)
			h.set(t, b, core.RetentionAlertHistory, 6)
			if _, err := h.svc.round(itestCtx(t), map[core.OrgID]bool{}); err != nil {
				t.Fatal(err)
			}
			if n := h.count(t, a, "alert_transitions", 6); n != 2 || h.converged(t, a) {
				t.Errorf("A: %d moved, converged %v; want 2 and pending", n, h.converged(t, a))
			}
			if n := h.count(t, b, "alert_transitions", 6); n != 1 || !h.converged(t, b) {
				t.Errorf("B: %d moved, converged %v; want 1 and converged", n, h.converged(t, b))
			}
			if n := storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM retention_progress"); n != 8 {
				t.Errorf("%d pairs touched, want 8 (2 policies × 4 units)", n)
			}
		})
	}
}

// TestConvergeTableFairness (T11-010): one unit's backlog never holds back another's: the
// transitions take 2 rows per round while the deliveries and the jobs finish in round 1; the
// policy converges only once the transitions are clean too.
func TestConvergeTableFairness(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			h.svc.batch, h.svc.jobBatch, h.svc.quota = 1, 1, 2
			a := h.org(t, "org-a")
			for range 20 {
				h.transition(t, a, 13, time.Now().Add(-time.Hour))
			}
			storetest.Exec(t, h.db.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, attempt,
				status, fencing) VALUES ($1, 13, $2, gen_random_uuid(), '\x00', 'default', '{default}', 0, 'expired', 1)`, uuid.UUID(a), monthStartAt(-10).Add(time.Hour))
			job, at := uuid.New(), time.Now().UTC().Add(-time.Hour)
			storetest.Exec(t, h.db.SuperURL, `INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid,
				integration_kind, route_id, reason, alerts, truncated, outcome, attempts, frozen_at)
				VALUES ($1, 13, $2, $3, gen_random_uuid(), 'hook', 'webhook', 'default', 'first', 2, 0, 'delivered', 1, $2)`, uuid.UUID(a), at, job)
			for _, hb := range []byte{1, 2} {
				storetest.Exec(t, h.db.SuperURL, `INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
					VALUES ($1, 13, $2, $3, gen_random_uuid(), $4, $2, 'firing', 'firing')`, uuid.UUID(a), at, job, []byte{hb, 2, 3, 4, 5, 6, 7, 8})
			}
			h.set(t, a, core.RetentionAlertHistory, 6)
			round := func() {
				t.Helper()
				if _, err := h.svc.round(itestCtx(t), map[core.OrgID]bool{}); err != nil {
					t.Fatal(err)
				}
			}
			clean := func(unit string) bool {
				return storetest.QueryString(t, h.db.SuperURL, "SELECT clean::text FROM retention_progress WHERE org_id = $1 AND tbl = $2", uuid.UUID(a), unit) == "true"
			}
			round()
			if n := h.count(t, a, "alert_transitions", 13); n != 18 {
				t.Errorf("round 1: %d transitions left, want 18", n)
			}
			if !clean("notification_deliveries") || !clean("notification_jobs") || h.count(t, a, "notification_deliveries", 13) != 0 ||
				h.count(t, a, "alert_notifications", 6) != 2 || h.count(t, a, "notification_job_log", 6) != 1 {
				t.Error("round 1: the deliveries or the jobs are not done and clean")
			}
			round()
			round()
			if n := h.count(t, a, "alert_transitions", 13); n != 14 || h.converged(t, a) {
				t.Errorf("round 3: %d transitions left, converged %v; want 14, not converged", n, h.converged(t, a))
			}
			for i := 0; i < 10 && !h.converged(t, a); i++ {
				round()
			}
			if h.count(t, a, "alert_transitions", 13) != 0 || !h.converged(t, a) {
				t.Error("not converged once the transitions were clean")
			}
		})
	}
}

// TestRetentionDomainsMatchSQL (T11-009): the SQL defaults, CHECK and converge units agree with
// core.RetentionDomains.
func TestRetentionDomainsMatchSQL(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			a := h.org(t, "org-a")
			for _, s := range core.RetentionDomains {
				if got := storetest.QueryInt(t, h.db.SuperURL, "SELECT pulsus_retention_default($1)", string(s.Domain)); got != s.Default {
					t.Errorf("%s: SQL default %d, Go %d", s.Domain, got, s.Default)
				}
				for _, cls := range s.Classes {
					if code := storetest.ExecCode(t, h.db.SuperURL, `INSERT INTO retention_policies (org_id, domain, rclass, changed_at) VALUES ($1, $2, $3, now())
						ON CONFLICT (org_id, domain) DO UPDATE SET rclass = EXCLUDED.rclass`, uuid.UUID(a), string(s.Domain), cls); code != "" {
						t.Errorf("%s class %d refused: %s", s.Domain, cls, code)
					}
				}
				var units []string
				for _, r := range storetest.QueryRows(t, h.db.SuperURL, "SELECT tbl FROM pulsus_retention_pending() WHERE org_id = $1 AND domain = $2 ORDER BY tbl",
					uuid.UUID(a), string(s.Domain)) {
					units = append(units, r[0])
				}
				if want := slices.Sorted(slices.Values(s.Tables)); !slices.Equal(units, want) {
					t.Errorf("%s: SQL units %v, Go %v", s.Domain, units, want)
				}
			}
			if code := storetest.ExecCode(t, h.db.SuperURL, "UPDATE retention_policies SET rclass = 7 WHERE org_id = $1 AND domain = 'alert_history'", uuid.UUID(a)); code != "23514" {
				t.Errorf("class 7 = %q, want 23514", code)
			}
		})
	}
}

// itest:retention-converge (TestRetentionConvergeShorter, T11-010, acceptance 2): 13 → 6 hides
// the older rows at once; the converge job purges them and moves the rest in batches of 2, and
// audits the convergence once with its counts.
func TestRetentionConvergeShorter(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			h.svc.batch = 2
			a := h.org(t, "org-a")
			for range 3 {
				h.transition(t, a, 13, monthStartAt(-10).Add(24*time.Hour))
			}
			for range 2 {
				h.transition(t, a, 13, monthStartAt(-2).Add(24*time.Hour))
			}
			h.set(t, a, core.RetentionAlertHistory, 6)
			if n := h.visible(t, a, "alert_transitions"); n != 2 {
				t.Errorf("before converge: %d visible, want 2", n)
			}
			if _, err := h.svc.Converge(itestCtx(t)); err != nil {
				t.Fatal(err)
			}
			if h.count(t, a, "alert_transitions", 13) != 0 || h.count(t, a, "alert_transitions", 6) != 2 || !h.converged(t, a) {
				t.Errorf("after converge: class 13 %d, class 6 %d, converged %v; want 0, 2, true", h.count(t, a, "alert_transitions", 13),
					h.count(t, a, "alert_transitions", 6), h.converged(t, a))
			}
			if got := h.audits(t, a, "retention_policy.converge"); len(got) != 1 || got[0] != `{"class": 6, "moved": 2, "purged": 3}` {
				t.Errorf("converge audits %q, want one {class 6, moved 2, purged 3}", got)
			}
		})
	}
}

// itest:retention-converge (TestRetentionConvergeLonger, T11-010, acceptance 2): 6 → 25 never
// shows what had expired under 6 months; the converge job moves the rest to class 25 and purges
// the expired row.
func TestRetentionConvergeLonger(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			a := h.org(t, "org-a")
			h.set(t, a, core.RetentionAlertHistory, 6)
			h.transition(t, a, 6, monthsAgo(3))
			h.transition(t, a, 6, monthsAgo(3).Add(time.Hour))
			expired := monthsAgo(6).Add(-3 * 24 * time.Hour)
			h.leaf(t, "alert_transitions_r6", time.Date(expired.Year(), expired.Month(), 1, 0, 0, 0, 0, time.UTC))
			h.transition(t, a, 6, expired)
			h.set(t, a, core.RetentionAlertHistory, 25)
			if n := h.visible(t, a, "alert_transitions"); n != 2 {
				t.Errorf("after 6 → 25: %d visible, want 2 (the expired row stays hidden)", n)
			}
			if _, err := h.svc.Converge(itestCtx(t)); err != nil {
				t.Fatal(err)
			}
			if h.count(t, a, "alert_transitions", 25) != 2 || h.count(t, a, "alert_transitions", 6) != 0 {
				t.Errorf("after converge: class 25 %d, class 6 %d; want 2 and 0", h.count(t, a, "alert_transitions", 25), h.count(t, a, "alert_transitions", 6))
			}
		})
	}
}

// itest:retention-converge (TestRetentionLateWrite, T11-010): a class-13 row written after the
// change converged (the previous release) is moved by the next run, which audits nothing new.
func TestRetentionLateWrite(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			a := h.org(t, "org-a")
			h.set(t, a, core.RetentionAlertHistory, 6)
			if _, err := h.svc.Converge(itestCtx(t)); err != nil || !h.converged(t, a) {
				t.Fatalf("first converge: %v, converged %v", err, h.converged(t, a))
			}
			h.transition(t, a, 13, time.Now().Add(-24*time.Hour))
			if _, err := h.svc.Converge(itestCtx(t)); err != nil {
				t.Fatal(err)
			}
			if h.count(t, a, "alert_transitions", 6) != 1 || h.count(t, a, "alert_transitions", 13) != 0 {
				t.Error("the late class-13 row was not moved")
			}
			if got := h.audits(t, a, "retention_policy.converge"); len(got) != 1 {
				t.Errorf("%d converge audits, want 1", len(got))
			}
		})
	}
}

// itest:retention-converge (TestRetentionHeldBeyondSevenDays, T11-008, T11-010): A changed from 6
// to 37 three months ago and is not converged. Its class-6 leaf of month −10 (below floor_min) is
// dropped; the one of month −8 is held (A still needs its rows) and logged as
// retention_drop_held; once the converge job moved them to class 37 the next maintenance drops it.
func TestRetentionHeldBeyondSevenDays(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, c)
			a := h.org(t, "org-a")
			fm := monthsAgo(9)
			storetest.Exec(t, h.db.SuperURL, `INSERT INTO retention_policies (org_id, domain, rclass, changed_at, floor_min)
				VALUES ($1, 'alert_history', 37, $2, $3)`, uuid.UUID(a), monthsAgo(3), fm)
			storetest.Exec(t, h.db.SuperURL, "CREATE TABLE public.alert_transitions_r6 PARTITION OF public.alert_transitions FOR VALUES IN (6) PARTITION BY RANGE (at)")
			storetest.Exec(t, h.db.SuperURL, "ALTER TABLE public.alert_transitions_r6 OWNER TO pulsus_owner")
			l8, l10 := h.leaf(t, "alert_transitions_r6", monthStartAt(-8)), h.leaf(t, "alert_transitions_r6", monthStartAt(-10))
			h.transition(t, a, 6, monthStartAt(-8).Add(48*time.Hour))
			h.transition(t, a, 6, monthStartAt(-8).Add(49*time.Hour))
			h.transition(t, a, 6, monthStartAt(-10).Add(48*time.Hour))
			ps, err := h.svc.Get(itestCtx(t), rc(a))
			if err != nil {
				t.Fatal(err)
			}
			if ps[0].Floor.Sub(fm).Abs() > time.Second || h.visible(t, a, "alert_transitions") != 2 {
				t.Errorf("floor %v (want %v), %d visible (want 2)", ps[0].Floor, fm, h.visible(t, a, "alert_transitions"))
			}
			rep, err := h.app.MaintainAlertingPartitions(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			h.svc.RecordHeld(itestCtx(t), rep.Held, rep.Busy)
			if rep.Held != 1 || h.exists(t, l10) || !h.exists(t, l8) {
				t.Errorf("maintenance %+v: −10 exists %v, −8 exists %v; want held 1, −10 dropped, −8 kept", rep, h.exists(t, l10), h.exists(t, l8))
			}
			if !strings.Contains(h.log.String(), `"msg":"retention_drop_held"`) {
				t.Errorf("no retention_drop_held record: %s", h.log.String())
			}
			if _, err := h.svc.Converge(itestCtx(t)); err != nil {
				t.Fatal(err)
			}
			if n := h.count(t, a, "alert_transitions", 37); n != 2 {
				t.Errorf("%d rows moved to class 37, want 2", n)
			}
			rep, err = h.app.MaintainAlertingPartitions(itestCtx(t))
			if err != nil || rep.Held != 0 || h.exists(t, l8) {
				t.Errorf("next maintenance %+v, %v: −8 exists %v; want it dropped", rep, err, h.exists(t, l8))
			}
		})
	}
}
