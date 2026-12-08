//go:build itest

package watchdog

import (
	"context"
	"net/http"
	"slices"
	"sort"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestMetaAlertFallback is itest:meta-alert-fallback (ALR-069, T16-017): contact point A's
// webhook starts answering 400 after ten deliveries; after three failed notifications the
// fallback B gets one first notification naming A, A gets no meta job, and the status shows A
// failing.
func TestMetaAlertFallback(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rcA, rcB := newRecv(t), newRecv(t)
			cpA, uidA := e.cp(t, "a", rcA.URL+"/a", 0)
			_, uidB := e.fallback(t, "b", rcB)
			e.startWorker(t)
			send := func(n int) {
				for range n {
					notifytest.Enqueue(t, e.db, e.org, cpA, notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 1})
				}
				waitFor(t, 60*time.Second, "A's jobs to finish", func() bool {
					return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE contact_point_id = $1 AND done_at IS NULL", cpA) == 0
				})
			}
			send(10)
			rcA.answer(http.StatusBadRequest)
			send(3)
			if f := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE contact_point_id = $1 AND status = 'failed'", cpA); f != 3 {
				t.Fatalf("%d failed notifications of A, want 3", f)
			}
			w := e.watchdog(t)
			e.pass(t, w)
			e.settledMeta(t)
			e.pass(t, w) // settles the delivery
			got := rcB.ok()
			if len(got) != 1 {
				t.Fatalf("B got %d notifications, want 1", len(got))
			}
			b := got[0].body
			if b.NotificationReason != ReasonFirst || b.Status != StateFiring || len(b.Alerts) != 1 {
				t.Fatalf("B's notification %s, want one first firing alert", got[0].raw)
			}
			a := b.Alerts[0]
			if a.Labels["pulsus_meta"] != string(core.PipelineIntegrationFailing) || a.Labels["contact_point"] != uidA ||
				a.Labels["integration"] != "hook" || a.Annotations["why"] != "consecutive" || a.Labels["alertname"] != "PipelineHealth" {
				t.Errorf("B's alert %+v, want integration_failing of %s/hook, why consecutive", a, uidA)
			}
			if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE contact_point_id = $1 AND payload->>'groupKey' = '@meta'", cpA); n != 0 {
				t.Errorf("%d meta jobs for A, want none", n)
			}
			if len(rcA.all()) != 13 {
				t.Errorf("A got %d requests, want its 13 notifications only", len(rcA.all()))
			}
			st, err := e.db.AlertingStatus(itestCtx(t), e.org)
			if err != nil {
				t.Fatal(err)
			}
			p := st.Pipeline
			if p.Fallback == nil || p.Fallback.UID != uidB || !p.Fallback.Usable || p.Blocked != "" || p.LastPassAt.IsZero() {
				t.Errorf("status pipeline %+v, want fallback %s usable, not blocked, checked", p, uidB)
			}
			i := slices.IndexFunc(p.Alerts, func(x core.PipelineAlert) bool {
				return x.Kind == core.PipelineIntegrationFailing && x.Subject == uidA+"/hook"
			})
			if i < 0 || p.Alerts[i].State != StateFiring || p.Alerts[i].Delivered["hook"] != StateFiring {
				t.Errorf("status alerts %+v, want %s/hook firing, delivered firing", p.Alerts, uidA)
			}
		})
	}
}

// TestMetaBackoffOrder (plan #577 review r4 #1, #2, #5): the first job meets 503 and backs off;
// the finding resolves meanwhile and nothing more is enqueued while the job is outstanding; once
// the receiver recovers, the jobs arrive in sequence order and the last is all_resolved.
func TestMetaBackoffOrder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			_, fb := e.fallback(t, "fb", rc)
			rule := e.lagRule(t, "lag")
			rc.answer(http.StatusServiceUnavailable)
			e.startWorker(t)
			w := e.watchdog(t)
			e.pass(t, w)
			waitFor(t, 30*time.Second, "the first attempt", func() bool { return len(rc.all()) > 0 })
			e.freshen(t, rule)
			e.pass(t, w)
			e.age(t, time.Hour)
			e.pass(t, w)
			if jobs := e.metaJobs(t); len(jobs) != 1 || jobs[0].Status != "pending" {
				t.Fatalf("meta jobs %+v, want one, still pending", jobs)
			}
			rc.answer(http.StatusOK)
			e.settledMeta(t)
			e.pass(t, w) // settles: the receiver holds the rule firing
			e.age(t, Window)
			e.pass(t, w) // the resolution
			e.settledMeta(t)
			e.pass(t, w)
			jobs := e.metaJobs(t)
			ok := rc.ok()
			if len(jobs) != 2 || len(ok) != 2 {
				t.Fatalf("%d jobs and %d deliveries, want 2 and 2", len(jobs), len(ok))
			}
			l := e.lane(t, fb)
			for i, p := range ok {
				if p.body.IdempotencyKey != jobs[i].Key {
					t.Errorf("delivery %d has key %s, want job %d's %s (sequence order)", i, p.body.IdempotencyKey, i, jobs[i].Key)
				}
			}
			last := ok[1].body
			if last.NotificationReason != ReasonAllResolved || last.Status != StateResolved || len(last.Alerts) != 1 ||
				last.Alerts[0].Status != StateResolved {
				t.Errorf("last delivery %s, want all_resolved, status resolved", ok[1].raw)
			}
			if ok[0].body.NotificationReason != ReasonFirst || ok[0].body.Status != StateFiring {
				t.Errorf("first delivery %s, want first firing", ok[0].raw)
			}
			if l.Lineage != "" || l.Seq != 0 {
				t.Errorf("lane %+v after all_resolved, want closed", l)
			}
		})
	}
}

// TestMetaWorkerStopped (plan #577 review r4 #4): 60 findings while no worker runs across two
// windows and a takeover; once the workers resume all 60 arrive; resolving them all sends
// some_resolved (still firing) then all_resolved.
func TestMetaWorkerStopped(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			e.fallback(t, "fb", rc)
			bad := e.failing(t, 60)
			w := e.watchdog(t)
			e.pass(t, w)
			e.age(t, Window)
			e.pass(t, w)
			e.age(t, Window)
			w2 := e.watchdog(t) // another replica takes over
			e.pass(t, w2)
			if jobs := e.metaJobs(t); len(jobs) != 1 || len(jobs[0].N.Alerts) != MaxAlerts || jobs[0].N.CommonAnnotations["truncated"] != "10" {
				t.Fatalf("meta jobs with no worker: %d, want 1 of 50 alerts, truncated 10", len(jobs))
			}
			// The job outlives its lifetime unsent: the next pass expires it and re-carries the state.
			e.exec(t, "UPDATE delivery_jobs SET expires_at = now() - interval '1 second' WHERE payload->>'groupKey' = '@meta' AND done_at IS NULL")
			e.pass(t, w2)
			e.startWorker(t)
			e.settledMeta(t)
			for range 3 {
				e.pass(t, w2)
				e.age(t, Window)
				e.pass(t, w2)
				e.settledMeta(t)
			}
			arrived := map[string]bool{}
			for _, p := range rc.ok() {
				for _, a := range p.body.Alerts {
					if a.Status == StateFiring {
						arrived[a.Labels["contact_point"]] = true
					}
				}
			}
			for _, uid := range bad {
				if !arrived[uid] {
					t.Fatalf("%s never arrived firing (%d of 60 did)", uid, len(arrived))
				}
			}
			before := len(rc.ok())
			e.recoverAll(t, w2)
			for range 3 {
				e.age(t, Window)
				e.pass(t, w2)
				e.settledMeta(t)
				e.pass(t, w2)
			}
			after := rc.ok()[before:]
			if len(after) != 2 {
				t.Fatalf("%d notifications after the resolutions, want 2", len(after))
			}
			if b := after[0].body; b.NotificationReason != ReasonSomeResolved || b.Status != StateFiring || len(b.Alerts) != MaxAlerts {
				t.Errorf("first resolution notification %s %s with %d alerts, want some_resolved firing with 50", b.NotificationReason, b.Status, len(b.Alerts))
			}
			if b := after[1].body; b.NotificationReason != ReasonAllResolved || b.Status != StateResolved || len(b.Alerts) != 10 {
				t.Errorf("second resolution notification %s %s with %d alerts, want all_resolved resolved with 10", b.NotificationReason, b.Status, len(b.Alerts))
			}
		})
	}
}

// TestLaneFirstFails (plan #577 review r5 #1): the lane's first job fails; the next is first
// again, on the same thread with seq 2; it expires unsent; after a restart of the watchdog and
// the receiver's repair the finding arrives.
func TestLaneFirstFails(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			_, fb := e.fallback(t, "fb", rc)
			e.lagRule(t, "lag")
			rc.answer(http.StatusBadRequest)
			e.startWorker(t)
			w := e.watchdog(t)
			e.pass(t, w)
			e.settledMeta(t)
			e.stopWorker()
			e.pass(t, w) // settles the failure and sends again at once
			jobs := e.metaJobs(t)
			if len(jobs) != 2 || jobs[0].Status != "failed" {
				t.Fatalf("meta jobs %+v, want the failed first and a second", jobs)
			}
			l := e.lane(t, fb)
			if jobs[1].N.Reason != ReasonFirst || jobs[1].N.Thread != jobs[0].N.Thread || l.Seq != 2 || jobs[1].Key != metaKeyHex(e.org, l.Lineage, 2) {
				t.Errorf("second job %s on thread %s (lane %+v), want first on %s with seq 2", jobs[1].N.Reason, jobs[1].N.Thread, l, jobs[0].N.Thread)
			}
			e.exec(t, "UPDATE delivery_jobs SET expires_at = now() - interval '1 second' WHERE id = $1", jobs[1].ID)
			w = e.watchdog(t) // restarted
			e.pass(t, w)
			rc.answer(http.StatusOK)
			e.startWorker(t)
			e.settledMeta(t)
			ok := rc.ok()
			if len(ok) != 1 || ok[0].body.NotificationReason != ReasonFirst || len(ok[0].body.Alerts) != 1 {
				t.Fatalf("deliveries %d, want one first with the finding", len(ok))
			}
			if jobs := e.metaJobs(t); jobs[1].Status != "expired" || jobs[2].N.Thread != jobs[0].N.Thread {
				t.Errorf("jobs %+v, want the second expired and the third on the same thread", jobs)
			}
		})
	}
}

// TestResolvedOwed (plan #577 review r5 #2): a finding that resolves while its firing job backs
// off keeps its row; the receiver gets the firing and then the resolution with its end, also when
// the resolution is owed for eight days.
func TestResolvedOwed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			e.fallback(t, "fb", rc)
			rule := e.lagRule(t, "lag")
			rc.answer(http.StatusServiceUnavailable)
			e.startWorker(t)
			w := e.watchdog(t)
			e.pass(t, w)
			waitFor(t, 30*time.Second, "the first attempt", func() bool { return len(rc.all()) > 0 })
			e.freshen(t, rule)
			e.pass(t, w)
			e.pass(t, w)
			if st := e.q(t, "SELECT coalesce((SELECT state FROM pipeline_alerts WHERE subject = $1), 'gone')", rule.String()); st != StateResolved {
				t.Fatalf("the resolved row is %s, want kept (resolved)", st)
			}
			resolvedAt := e.q(t, "SELECT to_char(resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS') FROM pipeline_alerts WHERE subject = $1", rule.String())
			rc.answer(http.StatusOK)
			e.settledMeta(t)
			e.pass(t, w)
			e.age(t, Window)
			e.pass(t, w)
			e.settledMeta(t)
			e.pass(t, w)
			ok := rc.ok()
			if len(ok) != 2 || ok[0].body.Status != StateFiring || ok[1].body.Alerts[0].Status != StateResolved ||
				len(ok[1].body.Alerts[0].EndsAt) < 19 || ok[1].body.Alerts[0].EndsAt[:19] != resolvedAt {
				t.Fatalf("deliveries %d, want the firing then the resolution ending %s", len(ok), resolvedAt)
			}
			if st := e.q(t, "SELECT coalesce((SELECT state FROM pipeline_alerts WHERE subject = $1), 'gone')", rule.String()); st != StateResolved {
				t.Errorf("the delivered resolution's row is %s, want kept for the status's 24 hours", st)
			}
			e.exec(t, "UPDATE pipeline_alerts SET resolved_at = resolved_at - interval '25 hours' WHERE subject = $1", rule.String())
			e.pass(t, w)
			if n := e.n(t, "SELECT count(*) FROM pipeline_alerts WHERE subject = $1", rule.String()); n != 0 {
				t.Errorf("a delivered resolution 25 hours old left its row (%d), want it cleaned up", n)
			}
			// Eight days owed: delivered firing, then the receiver is down while it resolves.
			rule2 := e.lagRule(t, "lag-2")
			e.pass(t, w)
			e.settledMeta(t)
			e.pass(t, w)
			rc.answer(http.StatusServiceUnavailable)
			e.freshen(t, rule2)
			e.pass(t, w)
			e.age(t, Window)
			e.pass(t, w)
			eightDays := "8 days"
			e.exec(t, "UPDATE pipeline_alerts SET since = since - $1::interval, resolved_at = resolved_at - $1::interval", eightDays)
			e.exec(t, "UPDATE pipeline_member_sent SET delivered_at = delivered_at - $1::interval", eightDays)
			e.exec(t, "UPDATE pipeline_lanes SET last_sent_at = last_sent_at - $1::interval WHERE last_sent_at IS NOT NULL", eightDays)
			e.exec(t, "UPDATE delivery_jobs SET expires_at = now() - interval '1 second' WHERE payload->>'groupKey' = '@meta' AND done_at IS NULL")
			e.stopWorker()
			e.pass(t, w)
			if st := e.q(t, "SELECT coalesce((SELECT state FROM pipeline_alerts WHERE subject = $1), 'gone')", rule2.String()); st != StateResolved {
				t.Fatalf("after eight days the owed row is %s, want kept", st)
			}
			rc.answer(http.StatusOK)
			e.startWorker(t)
			e.settledMeta(t)
			last := rc.ok()[len(rc.ok())-1].body
			if last.Alerts[0].Labels["rule_uid"] != "lag-2" || last.Alerts[0].Status != StateResolved || last.Alerts[0].EndsAt == "0001-01-01T00:00:00Z" {
				t.Errorf("last delivery %+v, want lag-2's resolution with its end", last)
			}
		})
	}
}

// TestLaneOutcomePruned (plan #577 review r5 #3): the firing job is delivered, the watchdog dies
// before settling and the job is pruned; the condition clears; a new watchdog settles from the
// lane's copy of the outcome and sends the resolution, never a second firing.
func TestLaneOutcomePruned(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			e.fallback(t, "fb", rc)
			rule := e.lagRule(t, "lag")
			e.startWorker(t)
			e.pass(t, e.watchdog(t))
			e.settledMeta(t)
			e.exec(t, "DELETE FROM delivery_jobs")
			e.freshen(t, rule)
			w := e.watchdog(t)
			e.pass(t, w)
			e.age(t, Window)
			e.pass(t, w)
			e.settledMeta(t)
			ok := rc.ok()
			if len(ok) != 2 || ok[0].body.NotificationReason != ReasonFirst || ok[1].body.NotificationReason != ReasonAllResolved {
				t.Fatalf("%d deliveries, want the first firing and then all_resolved", len(ok))
			}
		})
	}
}

// TestLaneCloseReopen (plan #577 review r5 #4): the delivered all_resolved settles with seq 0 on
// the migrated schema; a new finding opens a fresh lineage and thread.
func TestLaneCloseReopen(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			_, fb := e.fallback(t, "fb", rc)
			rule := e.lagRule(t, "lag")
			e.startWorker(t)
			w := e.watchdog(t)
			e.pass(t, w)
			e.settledMeta(t)
			first := e.lane(t, fb)
			e.freshen(t, rule)
			e.pass(t, w)
			e.age(t, Window)
			e.pass(t, w)
			e.settledMeta(t)
			e.pass(t, w)
			if l := e.lane(t, fb); l.Seq != 0 || l.Lineage != "" || l.FirstKey != "" || l.JobID != "" {
				t.Fatalf("lane after all_resolved %+v, want closed with seq 0", l)
			}
			e.stale(t, rule)
			e.pass(t, w)
			e.settledMeta(t)
			l := e.lane(t, fb)
			jobs := e.metaJobs(t)
			last := jobs[len(jobs)-1]
			if l.Seq != 1 || l.Lineage == first.Lineage || last.N.Reason != ReasonFirst || last.N.Thread == jobs[0].N.Thread {
				t.Errorf("reopened lane %+v, job %s on %s; want first, seq 1, a new lineage and thread", l, last.N.Reason, last.N.Thread)
			}
		})
	}
}

// TestFallbackABA (plan #577 review r5 #5): with A's job in backoff the fallback goes A → B → A
// and the findings change; no new A job is enqueued until A's retired lane settles; A then gets
// its old job and a first on a fresh lineage.
func TestFallbackABA(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rcA, rcB := newRecv(t), newRecv(t)
			cpA, uidA := e.fallback(t, "a", rcA)
			cpB, _ := e.cp(t, "b", rcB.URL+"/b", 10)
			e.lagRule(t, "lag-1")
			rcA.answer(http.StatusServiceUnavailable)
			e.startWorker(t)
			w := e.watchdog(t)
			e.pass(t, w)
			waitFor(t, 30*time.Second, "A's first attempt", func() bool { return len(rcA.all()) > 0 })
			e.setFallback(t, cpA, false)
			e.setFallback(t, cpB, true)
			e.pass(t, w)
			e.lagRule(t, "lag-2")
			e.setFallback(t, cpB, false)
			e.setFallback(t, cpA, true)
			e.pass(t, w)
			e.age(t, time.Hour)
			e.pass(t, w)
			if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE contact_point_id = $1 AND payload->>'groupKey' = '@meta'", cpA); n != 1 {
				t.Fatalf("%d A jobs while A's retired job is outstanding, want 1", n)
			}
			if l := e.lane(t, uidA); !l.Retired {
				t.Errorf("A's lane %+v, want the retired one kept until it settles", l)
			}
			rcA.answer(http.StatusOK)
			e.settledMeta(t)
			e.pass(t, w) // settles and deletes the retired lane, then opens a fresh one
			e.settledMeta(t)
			ok := rcA.ok()
			if len(ok) != 2 {
				t.Fatalf("A got %d deliveries, want its old job and a fresh first", len(ok))
			}
			jobs := slices.DeleteFunc(e.metaJobs(t), func(j metaJob) bool { return j.CP != uidA })
			if ok[0].body.IdempotencyKey != jobs[0].Key || ok[1].body.NotificationReason != ReasonFirst || len(ok[1].body.Alerts) != 2 ||
				jobs[1].N.Thread == jobs[0].N.Thread {
				t.Errorf("A's deliveries %s then %s with %d alerts; want the old job, then first with both rules on a new thread",
					ok[0].body.NotificationReason, ok[1].body.NotificationReason, len(ok[1].body.Alerts))
			}
		})
	}
}

// TestOverdueExpiry (plan #577 review r5 #6): with no worker the job passes its expires_at; the
// next pass expires it with the worker's unsent decision row and enqueues the current state
// before any worker resumes.
func TestOverdueExpiry(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			e.fallback(t, "fb", rc)
			e.lagRule(t, "lag")
			w := e.watchdog(t)
			e.pass(t, w)
			jobs := e.metaJobs(t)
			if len(jobs) != 1 {
				t.Fatalf("%d meta jobs, want 1", len(jobs))
			}
			lifetime := e.q(t, "SELECT round(extract(epoch FROM expires_at - created_at))::text FROM delivery_jobs WHERE id = $1", jobs[0].ID)
			if lifetime != "600" {
				t.Errorf("meta job lifetime %s s, want 600", lifetime)
			}
			e.exec(t, "UPDATE delivery_jobs SET expires_at = now() - interval '1 second' WHERE id = $1", jobs[0].ID)
			e.pass(t, w)
			jobs = e.metaJobs(t)
			if len(jobs) != 2 || jobs[0].Status != "expired" || jobs[1].Status != "pending" {
				t.Fatalf("meta jobs %+v, want the first expired and a second pending", jobs)
			}
			row := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT attempt::text, status, coalesce(reason, ''), coalesce(integration_kind, '') FROM notification_deliveries
				WHERE job_id = $1`, jobs[0].ID)
			if len(row) != 1 || row[0][0] != "0" || row[0][1] != "expired" || row[0][2] != "not sent within delivery lifetime" || row[0][3] != "" {
				t.Errorf("decision rows %v, want one attempt-0 expired 'not sent within delivery lifetime', no kind (as the worker's)", row)
			}
			e.startWorker(t)
			e.settledMeta(t)
			if ok := rc.ok(); len(ok) != 1 || ok[0].body.NotificationReason != ReasonFirst {
				t.Errorf("%d deliveries, want the second job's first", len(ok))
			}
		})
	}
}

// TestMetaFallbackReplaced (plan #577 review r4 #3): a pass that read A as the fallback is held;
// A → B commits; the pass resumes and enqueues nothing for A; another replica's pass sends B a
// first with every active finding on B's own lineage and thread.
func TestMetaFallbackReplaced(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rcA, rcB := newRecv(t), newRecv(t)
			cpA, _ := e.fallback(t, "a", rcA)
			cpB, uidB := e.cp(t, "b", rcB.URL+"/b", 10)
			e.lagRule(t, "lag-1")
			e.lagRule(t, "lag-2")
			e.startWorker(t)
			w := e.watchdog(t)
			reached, release := make(chan struct{}), make(chan struct{})
			w.hooks.afterInput = func(ctx context.Context, _ core.OrgID) {
				close(reached)
				<-release
			}
			done := make(chan error, 1)
			go func() { done <- w.Pass(itestCtx(t)) }()
			<-reached
			e.setFallback(t, cpA, false)
			e.setFallback(t, cpB, true)
			close(release)
			if err := <-done; err != nil {
				t.Fatalf("held pass: %v", err)
			}
			if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE contact_point_id = $1", cpA); n != 0 {
				t.Fatalf("%d jobs for A after the change committed, want none", n)
			}
			e.pass(t, e.watchdog(t))
			e.settledMeta(t)
			ok := rcB.ok()
			if len(ok) != 1 || ok[0].body.NotificationReason != ReasonFirst || len(ok[0].body.Alerts) != 2 {
				t.Fatalf("B got %d deliveries, want one first with both findings", len(ok))
			}
			if l := e.lane(t, uidB); l.Seq != 1 || l.Lineage == "" {
				t.Errorf("B's lane %+v, want its own lineage at seq 1", l)
			}
			if len(rcA.all()) != 0 {
				t.Errorf("A got %d requests, want none", len(rcA.all()))
			}
		})
	}
}

// TestMetaNoDestination (plan #577 review r1 #8): with every fallback integration disabled (by
// the API's write, and by an older release's PUT that knows no fallback flag) nothing is
// enqueued and the organisation is blocked no_destination; once one is enabled one job carries
// every finding.
func TestMetaNoDestination(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			fbID, _ := e.fallback(t, "fb", rc)
			e.lagRule(t, "lag-1")
			e.lagRule(t, "lag-2")
			setDisabled := func(sql string, disabled bool) {
				t.Helper()
				err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
					return tx.ExecForTest(ctx, sql, fbID, disabled)
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			// The contact-point API's write: the whole row, the flag included.
			const apiWrite = `UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,disabled}', to_jsonb($2::boolean)),
				is_fallback = true, version = version + 1, updated_at = now() WHERE org_id = pulsus_org() AND id = $1`
			// An older release's PUT (schema 18): no is_fallback column in its statement.
			const oldPut = `UPDATE contact_points SET name = name, integrations = jsonb_set(integrations, '{0,disabled}', to_jsonb($2::boolean)),
				delivery = delivery, is_default = is_default, version = version + 1, updated_at = now() WHERE org_id = pulsus_org() AND id = $1`
			e.startWorker(t)
			w := e.watchdog(t)
			for _, write := range []string{apiWrite, oldPut} {
				setDisabled(write, true)
				e.pass(t, w)
				if b := e.q(t, "SELECT coalesce(blocked, '') FROM pipeline_notify_state WHERE org_id = $1", uuid.UUID(e.org)); b != "no_destination" {
					t.Errorf("blocked %q, want no_destination", b)
				}
				if jobs := e.metaJobs(t); len(jobs) != 0 {
					t.Errorf("%d meta jobs with no destination, want none", len(jobs))
				}
				if f := e.q(t, "SELECT is_fallback::text FROM contact_points WHERE id = $1", fbID); f != "true" {
					t.Errorf("is_fallback %s after the write, want true", f)
				}
			}
			setDisabled(oldPut, false)
			e.pass(t, w)
			e.settledMeta(t)
			ok := rc.ok()
			got := subjects(ok[0].body, "rule_uid")
			sort.Strings(got)
			if len(ok) != 1 || len(got) != 2 || got[0] != "lag-1" || got[1] != "lag-2" {
				t.Errorf("deliveries %d with %v, want one carrying both rules", len(ok), got)
			}
			if b := e.q(t, "SELECT coalesce(blocked, '') FROM pipeline_notify_state WHERE org_id = $1", uuid.UUID(e.org)); b != "" {
				t.Errorf("blocked %q once enabled, want none", b)
			}
		})
	}
}
