//go:build itest

package backlog

import (
	"context"
	"math"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestBacklogGauges (#580 code review r1 #4): with nothing consuming (no dispatcher, no delivery
// worker), the refresher reports every organisation's stored outbox and delivery backlog and the
// age of the oldest due item.
func TestBacklogGauges(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default", Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatal(err)
			}
			d, err := store.Open(ctx, db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(d.Close)
			var orgs []uuid.UUID
			for i, slug := range []string{"org-a", "org-b"} {
				org := uuid.New()
				orgs = append(orgs, org)
				storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $2)", org, slug)
				for n := range i + 1 { // A: 1 event and 1 job; B: 2 of each
					key := []byte{byte(i), byte(n)}
					storetest.Exec(t, db.SuperURL, `INSERT INTO alert_events (org_id, kind, idem_key, body, visible_at)
						VALUES ($1, 'meta', sha256($2), '{}', now() - interval '90 seconds')`, org, key)
					storetest.Exec(t, db.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid,
						integration_idx, kind, due_at, max_attempts, timeout_ms, expires_at, fencing, payload)
						VALUES ($1, gen_random_uuid(), sha256($2), gen_random_uuid(), 'hook', 0, 'notification',
						now() - interval '30 seconds', 6, 10000, now() + interval '1 day', 1, '{}')`, org, key)
				}
			}
			reg := prometheus.NewRegistry()
			r, err := New(Options{DB: d, Registerer: reg})
			if err != nil {
				t.Fatal(err)
			}
			if err := r.Refresh(ctx); err != nil {
				t.Fatal(err)
			}
			if got := testutil.ToFloat64(r.outbox); got != 3 {
				t.Errorf("dash_alerting_outbox_pending = %v, want 3 (both organisations)", got)
			}
			if got := testutil.ToFloat64(r.jobs); got != 3 {
				t.Errorf("dash_alerting_delivery_jobs_pending = %v, want 3", got)
			}
			if got := testutil.ToFloat64(r.outboxOldest); got < 85 || got > 150 {
				t.Errorf("dash_alerting_outbox_oldest_pending_seconds = %v, want about 90", got)
			}
			if got := testutil.ToFloat64(r.jobsOldestDue); got < 25 || got > 90 {
				t.Errorf("dash_alerting_delivery_oldest_due_seconds = %v, want about 30", got)
			}
			// Two replicas read the same rows (code review r2 #2): the ages are Postgres's, so they agree
			// with each other and with Postgres whatever each replica's clock says. The package reads
			// no local clock (TestNoLocalClock).
			r2, err := New(Options{DB: d})
			if err != nil {
				t.Fatal(err)
			}
			if err := r2.Refresh(ctx); err != nil {
				t.Fatal(err)
			}
			pgEvent, _ := strconv.ParseFloat(storetest.QueryString(t, db.SuperURL,
				"SELECT extract(epoch FROM now() - min(visible_at))::text FROM alert_events WHERE consumed_at IS NULL"), 64)
			pgDue, _ := strconv.ParseFloat(storetest.QueryString(t, db.SuperURL,
				"SELECT extract(epoch FROM now() - min(due_at))::text FROM delivery_jobs WHERE done_at IS NULL"), 64)
			for _, c := range []struct {
				name     string
				a, b, pg float64
			}{{"outbox", testutil.ToFloat64(r.outboxOldest), testutil.ToFloat64(r2.outboxOldest), pgEvent},
				{"due", testutil.ToFloat64(r.jobsOldestDue), testutil.ToFloat64(r2.jobsOldestDue), pgDue}} {
				if math.Abs(c.a-c.b) > 2 || math.Abs(c.a-c.pg) > 2 {
					t.Errorf("%s age: replica 1 %v, replica 2 %v, Postgres %v; want equal within 2 s", c.name, c.a, c.b, c.pg)
				}
			}
			storetest.Exec(t, db.SuperURL, "UPDATE alert_events SET consumed_at = now() WHERE org_id = $1", orgs[1])
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET status = 'delivered', done_at = now() WHERE org_id = $1", orgs[1])
			if err := r.Refresh(ctx); err != nil {
				t.Fatal(err)
			}
			if o, j := testutil.ToFloat64(r.outbox), testutil.ToFloat64(r.jobs); o != 1 || j != 1 {
				t.Errorf("after B drained: outbox %v jobs %v, want 1 and 1", o, j)
			}
			// Messages after a silence wait for hours at a receiver with a low limit (ADR-0098): they have gauges of their own, so they don't hide a backlog of new alerts.
			storetest.Exec(t, db.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid,
				integration_idx, kind, due_at, max_attempts, timeout_ms, expires_at, fencing, payload, after_mute)
				SELECT $1, gen_random_uuid(), sha256(int4send(g)), gen_random_uuid(), 'hook', 0, 'notification', now() - interval '2 hours', 6, 10000, now() + interval '1 day', 1, '{}', true
				FROM generate_series(1, 5) g`, orgs[0])
			if err := r.Refresh(ctx); err != nil {
				t.Fatal(err)
			}
			gauge := func(name string) float64 {
				mfs, err := reg.Gather()
				if err != nil {
					t.Fatal(err)
				}
				for _, mf := range mfs {
					if mf.GetName() == name {
						return mf.GetMetric()[0].GetGauge().GetValue()
					}
				}
				return -1
			}
			if got := gauge("dash_alerting_delivery_jobs_pending"); got != 1 {
				t.Errorf("%v jobs pending beside those after a silence, want 1", got)
			}
			if got := gauge("dash_alerting_delivery_oldest_due_seconds"); got < 25 || got > 90 {
				t.Errorf("the oldest due job beside those after a silence waits for %v s, want about 30", got)
			}
			if got := gauge("dash_alerting_delivery_after_mute_jobs_pending"); got != 5 {
				t.Errorf("%v jobs after a silence pending, want 5", got)
			}
			if got := gauge("dash_alerting_delivery_after_mute_oldest_due_seconds"); got < 7195 || got > 7300 {
				t.Errorf("the oldest due job after a silence waits for %v s, want about 7200", got)
			}
			// All that wait after a silence are those of owners, which are due by gate_due_at alone (#703).
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET due_at = 'infinity', gate_due_at = now() - interval '3 hours' WHERE after_mute")
			if err := r.Refresh(ctx); err != nil {
				t.Errorf("with owners' jobs alone: %v", err)
			}
			if got := gauge("dash_alerting_delivery_after_mute_oldest_due_seconds"); got < 10795 || got > 10900 {
				t.Errorf("the oldest due owner's job after a silence waits for %v s, want about 10800", got)
			}
			storetest.Exec(t, db.SuperURL, "UPDATE delivery_jobs SET due_at = 'infinity', gate_due_at = now() - interval '1 hour' WHERE NOT after_mute AND done_at IS NULL")
			if err := r.Refresh(ctx); err != nil {
				t.Errorf("with owners' jobs alone: %v", err)
			}
			if got := gauge("dash_alerting_delivery_oldest_due_seconds"); got < 3595 || got > 3700 {
				t.Errorf("the oldest due owner's job waits for %v s, want about 3600", got)
			}
		})
	}
}
