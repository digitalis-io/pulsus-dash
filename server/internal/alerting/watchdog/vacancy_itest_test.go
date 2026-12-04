//go:build itest

package watchdog

import (
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestLeaderVacancy (plan #577 §3.2, T19 §4.10): the leader gap is finite in every case: a lease
// never held and an older release's release are stamped at their first observation, a graceful
// release at its own now(), a natural expiry at expires_at. A handover within 2 s does not page;
// an expiry 31 s ago pages no_leader in the bootstrap organisation; two replicas stamp a vacancy
// once.
func TestLeaderVacancy(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			w := e.watchdog(t)
			gap := func() time.Duration {
				t.Helper()
				st, err := e.db.AlertingStatus(itestCtx(t), e.org)
				if err != nil {
					t.Fatal(err)
				}
				return st.Pipeline.LeaderGap
			}
			vacant := func() string {
				t.Helper()
				return e.q(t, "SELECT coalesce(vacant_since::text, 'null') FROM job_leases WHERE job_key = 'alerting/leader'")
			}
			noLeader := func() string {
				t.Helper()
				return e.q(t, "SELECT coalesce((SELECT state FROM pipeline_alerts WHERE org_id = $1 AND kind = 'no_leader'), 'none')", uuid.UUID(e.org))
			}

			// Never held: stamped at the first observation; the gap is finite.
			if v := vacant(); v != "null" {
				t.Fatalf("vacant_since before any pass = %s, want NULL", v)
			}
			e.pass(t, w)
			if v := vacant(); v == "null" {
				t.Fatal("a lease never held is not stamped vacant at the first pass")
			}
			if g := gap(); g < 0 || g > 5*time.Second {
				t.Errorf("never-held gap %v, want small and finite", g)
			}

			// A graceful release stamps its own now(); a handover 2 s later does not page.
			conn, err := e.db.OpenLeaseConn(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(conn.Close)
			res, err := e.db.Reserve(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(res.Close)
			holder := uuid.New()
			if r, err := conn.TryAcquire(itestCtx(t), core.JobAlertingLeader, holder, 15*time.Second); err != nil || !r.Acquired {
				t.Fatalf("acquire: %+v %v", r, err)
			}
			e.pass(t, w)
			if g := gap(); g != 0 {
				t.Errorf("gap with a live lease %v, want 0", g)
			}
			if ok, err := res.Release(itestCtx(t), core.JobAlertingLeader, holder); err != nil || !ok {
				t.Fatalf("release: %v %v", ok, err)
			}
			released := e.q(t, "SELECT coalesce(vacant_since >= acquired_at, false)::text FROM job_leases WHERE job_key = 'alerting/leader'")
			if v := vacant(); v == "null" || released != "true" {
				t.Errorf("a graceful release left vacant_since %s", v)
			}
			time.Sleep(2 * time.Second)
			e.pass(t, w)
			if g := gap(); g < 2*time.Second || g > 10*time.Second {
				t.Errorf("gap 2 s after a release %v, want about 2 s", g)
			}
			holder2 := uuid.New()
			if r, err := conn.TryAcquire(itestCtx(t), core.JobAlertingLeader, holder2, 15*time.Second); err != nil || !r.Acquired {
				t.Fatalf("re-acquire: %+v %v", r, err)
			}
			e.pass(t, w)
			if s := noLeader(); s != "none" {
				t.Errorf("a 2 s handover left no_leader %s, want none", s)
			}

			// A natural expiry 31 s ago: vacant_since = expires_at, the gap exceeds 30 s, it pages.
			e.exec(t, "UPDATE job_leases SET expires_at = now() - interval '31 seconds' WHERE job_key = 'alerting/leader'")
			e.pass(t, w)
			if same := e.q(t, "SELECT (vacant_since = expires_at)::text FROM job_leases WHERE job_key = 'alerting/leader'"); same != "true" {
				t.Errorf("a natural expiry is not stamped at expires_at")
			}
			if g := gap(); g <= NoLeaderAfter {
				t.Errorf("gap after an expiry 31 s ago %v, want above 30 s", g)
			}
			if s := noLeader(); s != StateFiring {
				t.Errorf("no_leader %s after a 31 s vacancy, want firing", s)
			}

			// An older release's release (no stamp): first observation, finite.
			holder3 := uuid.New()
			if r, err := conn.TryAcquire(itestCtx(t), core.JobAlertingLeader, holder3, 15*time.Second); err != nil || !r.Acquired {
				t.Fatalf("acquire 3: %+v %v", r, err)
			}
			e.pass(t, w)
			if s := noLeader(); s != StateResolved {
				t.Errorf("no_leader %s with a live leader, want resolved", s)
			}
			e.exec(t, "UPDATE job_leases SET expires_at = '-infinity' WHERE job_key = 'alerting/leader'")
			e.pass(t, w)
			if g := gap(); g < 0 || g > 5*time.Second {
				t.Errorf("gap after an older release's release %v, want small and finite", g)
			}

			// Two replicas observing one vacancy stamp it once.
			holder4 := uuid.New()
			if r, err := conn.TryAcquire(itestCtx(t), core.JobAlertingLeader, holder4, time.Second); err != nil || !r.Acquired {
				t.Fatalf("acquire 4: %+v %v", r, err)
			}
			time.Sleep(1500 * time.Millisecond)
			w2 := e.watchdog(t)
			var wg sync.WaitGroup
			for _, x := range []*Watchdog{w, w2} {
				wg.Add(1)
				go func() {
					defer wg.Done()
					_ = x.Pass(itestCtx(t))
				}()
			}
			wg.Wait()
			first := vacant()
			time.Sleep(100 * time.Millisecond)
			e.pass(t, w2)
			if v := vacant(); v != first || v == "null" {
				t.Errorf("vacant_since %s then %s, want one stamp", first, v)
			}
			if same := e.q(t, "SELECT (vacant_since = expires_at)::text FROM job_leases WHERE job_key = 'alerting/leader'"); same != "true" {
				t.Errorf("the stale stamp was not replaced by this vacancy's expiry")
			}
		})
	}
}
