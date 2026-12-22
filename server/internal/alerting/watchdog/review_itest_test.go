//go:build itest

package watchdog

import (
	"context"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The lane rules of #577 code review r1: integration caps, refires, unknown outcomes, overdue
// expiry after a send mark, reselection between visits, visit order and the status's fallback.

// cycle runs passes the way a stream of visits does: pass, wait for the meta jobs, move the window.
func (e *henv) cycle(t *testing.T, w *Watchdog, n int) {
	t.Helper()
	for range n {
		e.pass(t, w)
		e.settledMeta(t)
		e.age(t, Window)
	}
	e.pass(t, w)
	e.settledMeta(t)
	e.pass(t, w)
}

// TestMetaMaxAlerts (#577 review r1 #1): through a fallback webhook with maxAlerts 1, two
// findings and their resolutions arrive one per window, each body whole (nothing truncated by the
// worker), and nothing is lost.
func TestMetaMaxAlerts(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			id := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Name: "fb", Retries: 10, TimeoutSeconds: 5,
				Hook: notifytest.Hook{URL: rc.URL + "/fb", MaxAlerts: 1}})
			e.setFallback(t, id, true)
			r1, r2 := e.lagRule(t, "lag-1"), e.lagRule(t, "lag-2")
			e.startWorker(t)
			w := e.watchdog(t)
			e.cycle(t, w, 5)
			e.freshen(t, r1)
			e.freshen(t, r2)
			e.cycle(t, w, 5)
			got := map[string]int{}
			for _, p := range rc.ok() {
				if len(p.body.Alerts) != 1 || p.body.TruncatedAlerts != 0 {
					t.Fatalf("a body with %d alerts (%d truncated), want exactly 1: %s", len(p.body.Alerts), p.body.TruncatedAlerts, p.raw)
				}
				a := p.body.Alerts[0]
				got[a.Labels["rule_uid"]+" "+a.Status]++
			}
			for _, want := range []string{"lag-1 firing", "lag-2 firing", "lag-1 resolved", "lag-2 resolved"} {
				if got[want] != 1 {
					t.Errorf("%s received %d times, want once (all %v)", want, got[want], got)
				}
			}
		})
	}
}

// TestRefireOwed (#577 review r1 #2): a delivered firing resolves and fires again in separate
// visits inside one window; the receiver gets the earlier episode's resolution, then the new
// firing, in order.
func TestRefireOwed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			e.fallback(t, "fb", rc)
			rule := e.lagRule(t, "lag")
			e.startWorker(t)
			w := e.watchdog(t)
			e.pass(t, w)
			e.settledMeta(t)
			e.pass(t, w)
			e.freshen(t, rule)
			e.pass(t, w)
			e.stale(t, rule)
			e.pass(t, w)
			if n := len(e.metaJobs(t)); n != 1 {
				t.Fatalf("%d meta jobs inside the window, want 1", n)
			}
			e.cycle(t, w, 3)
			ok := rc.ok()
			if len(ok) != 3 {
				t.Fatalf("%d deliveries, want the firing, its resolution and the new firing", len(ok))
			}
			first, res, again := ok[0].body.Alerts, ok[1].body.Alerts, ok[2].body.Alerts
			if len(first) != 1 || first[0].Status != StateFiring || len(res) != 1 || res[0].Status != StateResolved ||
				res[0].StartsAt != first[0].StartsAt || res[0].EndsAt == "0001-01-01T00:00:00Z" ||
				len(again) != 1 || again[0].Status != StateFiring || !parseRFC(t, again[0].StartsAt).After(parseRFC(t, first[0].StartsAt)) {
				t.Errorf("deliveries %s / %s / %s, want firing, its resolution, then a later firing", ok[0].raw, ok[1].raw, ok[2].raw)
			}
		})
	}
}

// TestRefireTeams (#755 code review r1 #3): the refire of TestRefireOwed through a Microsoft Teams
// fallback: the middle notification has status firing and carries only the earlier episode's
// resolution, and its card reads firing, never "No data".
func TestRefireTeams(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			id := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Name: "fb", Retries: 10, TimeoutSeconds: 5,
				Hook: notifytest.Hook{Kind: "teams", URL: rc.URL + "/fb"}})
			e.setFallback(t, id, true)
			rule := e.lagRule(t, "lag")
			e.startWorker(t)
			w := e.watchdog(t)
			e.pass(t, w)
			e.settledMeta(t)
			e.pass(t, w)
			e.freshen(t, rule)
			e.pass(t, w)
			e.stale(t, rule)
			e.pass(t, w)
			e.cycle(t, w, 3)
			ok := rc.ok()
			want := []string{`"text":"Firing · 1 firing"`, `"text":"Firing · 1 resolved"`, `"text":"Firing · 1 firing"`}
			if len(ok) != len(want) {
				t.Fatalf("%d cards, want %d", len(ok), len(want))
			}
			for i, s := range want {
				if raw := string(ok[i].raw); !strings.Contains(raw, s) || strings.Contains(raw, `"style":"emphasis"`) || strings.Contains(raw, "No data") {
					t.Errorf("card %d: %s, want %s and a colour", i, raw, s)
				}
			}
		})
	}
}

// waitInFlight waits until job has an in_flight attempt row.
func (e *henv) waitInFlight(t *testing.T, job uuid.UUID) {
	t.Helper()
	waitFor(t, 30*time.Second, "the send mark", func() bool {
		return e.n(t, "SELECT count(*) FROM notification_deliveries WHERE job_id = $1 AND status = 'in_flight'", job) == 1
	})
}

// history is a job's outcome and its attempt rows as text, ids and times left out.
func (e *henv) history(t *testing.T, job uuid.UUID) string {
	t.Helper()
	out := e.q(t, `SELECT status || '|' || coalesce(last_error, '') || '|' || attempt || '|' || lost_resends || '|' || unknown_pending || '|' || claim_token
		FROM delivery_jobs WHERE id = $1`, job)
	for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, `SELECT attempt::text, status, coalesce(error_class, ''), coalesce(error, ''),
		coalesce(reason, ''), coalesce(integration_kind, 'NULL'), (fencing = (SELECT claim_token FROM delivery_jobs WHERE id = $1))::text
		FROM notification_deliveries WHERE job_id = $1 ORDER BY attempt, status`, job) {
		out += "\n" + strings.Join(r, "|")
	}
	return out
}

// TestOverdueExpiryAfterMark (#577 review r1 #3): a worker dies after its send mark, and the claim
// and the lifetime pass. The watchdog's expiry of the lane's job leaves the same history (the
// attempt unknown, a lost resend counted, the decision reason, the token) as a worker's recovery
// of an ordinary job in the same state.
func TestOverdueExpiryAfterMark(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			fbID, _ := e.fallback(t, "fb", rc)
			e.startWorkerWith(t, func(p notify.HookPoint, _ *notify.HookInfo) bool { return p != notify.HookAfterMark })
			plain, _ := notifytest.Enqueue(t, e.db, e.org, fbID, notifytest.Job{Notification: notifytest.Fixture(1)})
			e.waitInFlight(t, plain)
			e.lagRule(t, "lag")
			w := e.watchdog(t)
			e.pass(t, w)
			meta := e.metaJobs(t)[0].ID
			e.waitInFlight(t, meta)
			e.stopWorker()
			e.exec(t, "UPDATE delivery_jobs SET claim_expires_at = now() - interval '1 second', expires_at = now() - interval '1 second' WHERE id IN ($1, $2)",
				plain, meta)
			e.pass(t, w) // the watchdog expires the lane's job
			e.startWorker(t)
			waitFor(t, 30*time.Second, "the worker's recovery", func() bool {
				return e.q(t, "SELECT status FROM delivery_jobs WHERE id = $1", plain) != "pending"
			})
			got, want := e.history(t, meta), e.history(t, plain)
			if got != want {
				t.Errorf("watchdog expiry:\n%s\nworker recovery:\n%s", got, want)
			}
			if !strings.Contains(want, "retry-after beyond delivery lifetime") || !strings.Contains(want, "unknown|lost") {
				t.Errorf("worker recovery history %s, want the unknown attempt and the lifetime reason", want)
			}
		})
	}
}

// TestUnknownOutcomeOwed (#577 review r1 #4): the receiver accepts a firing but the worker dies
// before recording it; the job expires; another watchdog takes over; the finding clears. The
// receiver gets the resolution.
func TestUnknownOutcomeOwed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			e.fallback(t, "fb", rc)
			rule := e.lagRule(t, "lag")
			e.startWorkerWith(t, func(p notify.HookPoint, _ *notify.HookInfo) bool { return p != notify.HookAfterSend })
			e.pass(t, e.watchdog(t))
			waitFor(t, 30*time.Second, "the receiver's acceptance", func() bool { return len(rc.ok()) == 1 })
			e.stopWorker()
			e.exec(t, "UPDATE delivery_jobs SET claim_expires_at = now() - interval '1 second', expires_at = now() - interval '1 second' WHERE done_at IS NULL")
			e.freshen(t, rule)
			w := e.watchdog(t) // takeover
			e.pass(t, w)
			e.startWorker(t)
			e.settledMeta(t)
			ok := rc.ok()
			if len(ok) != 2 || len(ok[1].body.Alerts) != 1 || ok[1].body.Alerts[0].Status != StateResolved || ok[1].body.Status != StateResolved {
				t.Fatalf("%d deliveries, want the accepted firing then its resolution", len(ok))
			}
			e.pass(t, w)
			if st := e.q(t, "SELECT string_agg(sent_state, ',') FROM pipeline_member_sent"); st != StateResolved {
				t.Errorf("the receiver holds %s, want resolved", st)
			}
		})
	}
}

// TestFallbackABABetweenVisits (#577 review r1 #5): with A's job in backoff, A → B → A commits
// between two visits and the findings change. A's earlier selection's job stays the only one to
// A until it settles; then A gets a fresh first on a new lineage and thread.
func TestFallbackABABetweenVisits(t *testing.T) {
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
			e.setFallback(t, cpB, false)
			e.setFallback(t, cpA, true)
			e.lagRule(t, "lag-2")
			e.pass(t, w)
			e.age(t, time.Hour)
			e.pass(t, w)
			if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE contact_point_id = $1 AND payload->>'groupKey' = '@meta'", cpA); n != 1 {
				t.Fatalf("%d A jobs while the earlier selection's job is outstanding, want 1", n)
			}
			if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE contact_point_id = $1", cpB); n != 0 {
				t.Errorf("%d B jobs, want none (never seen selected)", n)
			}
			rcA.answer(http.StatusOK)
			e.settledMeta(t)
			e.pass(t, w)
			e.settledMeta(t)
			ok := rcA.ok()
			jobs := e.metaJobs(t)
			if len(ok) != 2 || len(jobs) != 2 || ok[1].body.NotificationReason != ReasonFirst || len(ok[1].body.Alerts) != 2 ||
				jobs[1].N.Thread == jobs[0].N.Thread {
				t.Errorf("A got %d deliveries of %d jobs, want the old job then a first with both rules on a new thread", len(ok), len(jobs))
			}
			if gen := e.q(t, "SELECT fallback_generation::text FROM contact_points WHERE id = $1", cpA); gen != "2" {
				t.Errorf("A's fallback generation %s, want 2", gen)
			}
			_ = uidA
		})
	}
}

// TestWatchdogVisitOrder (#577 review r1 #6): when every pass runs out of budget before the end of
// the organisation list, the next pass starts with the organisations checked longest ago, so every
// organisation is visited.
func TestWatchdogVisitOrder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			for range 5 {
				e.exec(t, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, 'Org')", uuid.New(), "org-"+uuid.NewString()[:8])
			}
			w, err := New(Options{DB: e.db, Bootstrap: e.org, DeliveryEnabled: true, MinRevisit: time.Nanosecond, PassBudget: 1100 * time.Millisecond,
				VisitTimeout: 500 * time.Millisecond,
				Registerer:   prometheus.NewRegistry()})
			if err != nil {
				t.Fatal(err)
			}
			w.hooks.afterInput = func(ctx context.Context, _ core.OrgID) {
				select {
				case <-time.After(400 * time.Millisecond):
				case <-ctx.Done():
				}
			}
			for range 4 {
				_ = w.Pass(itestCtx(t)) // over budget: an error is expected
			}
			if n := e.n(t, "SELECT count(*) FROM orgs o WHERE o.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM pipeline_notify_state s WHERE s.org_id = o.id AND s.checked_at IS NOT NULL)"); n != 0 {
				t.Errorf("%d organisations never visited across 4 overrunning passes, want 0", n)
			}
		})
	}
}

// TestStatusFallbackReplaced (#577 review r1 #7): right after A is replaced by B (both with an
// integration "hook"), before any pass, the status shows B with nothing delivered, and the block
// reason follows B's own usability.
func TestStatusFallbackReplaced(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rcA, rcB := newRecv(t), newRecv(t)
			cpA, _ := e.fallback(t, "a", rcA)
			cpB, uidB := e.cp(t, "b", rcB.URL+"/b", 10)
			e.lagRule(t, "lag")
			e.startWorker(t)
			w := e.watchdog(t)
			e.pass(t, w)
			e.settledMeta(t)
			e.pass(t, w)
			status := func() core.PipelineStatus {
				t.Helper()
				st, err := e.db.AlertingStatus(itestCtx(t), e.org)
				if err != nil {
					t.Fatal(err)
				}
				return st.Pipeline
			}
			if p := status(); len(p.Alerts) != 1 || p.Alerts[0].Delivered["hook"] != StateFiring {
				t.Fatalf("status before the switch %+v, want A's hook holding the alert firing", p)
			}
			e.setFallback(t, cpA, false)
			e.setFallback(t, cpB, true)
			p := status()
			if p.Fallback == nil || p.Fallback.UID != uidB || len(p.Alerts) != 1 || len(p.Alerts[0].Delivered) != 0 || p.Blocked != "" {
				t.Errorf("status after A → B %+v, want B with nothing delivered and no block", p)
			}
			e.exec(t, "UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,disabled}', 'true') WHERE id = $1", cpB)
			if p := status(); p.Blocked != "no_destination" {
				t.Errorf("blocked %q with B's only integration disabled, want no_destination", p.Blocked)
			}
			e.setFallback(t, cpB, false)
			if p := status(); p.Blocked != "no_fallback" || p.Fallback != nil {
				t.Errorf("status with no fallback %+v, want no_fallback", p)
			}
		})
	}
}

func parseRFC(t *testing.T, s string) time.Time {
	t.Helper()
	at, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		t.Fatalf("time %q: %v", s, err)
	}
	return at
}

// TestMetaShortBody (#577 review r1 #1): an older worker renders a meta job with the
// integration's live maxAlerts, lowered after the enqueue, and its body carries fewer alerts than
// the job's members. The trigger marks the delivered job's outcome unknown, so no member is
// recorded as delivered: the firings are held maybe_firing and sent again.
func TestMetaShortBody(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			e.fallback(t, "fb", rc)
			e.lagRule(t, "lag-1")
			e.lagRule(t, "lag-2")
			w := e.watchdog(t)
			e.pass(t, w)
			jobs := e.metaJobs(t)
			if len(jobs) != 1 || len(jobs[0].N.Alerts) != 2 {
				t.Fatalf("%d meta jobs, want one with both findings", len(jobs))
			}
			// The older worker's delivery of a body truncated to one alert.
			e.exec(t, `UPDATE delivery_jobs SET status = 'delivered', done_at = now(), attempt = 1,
				body = convert_to('{"version":"4","alerts":[{"status":"firing"}],"truncatedAlerts":1}', 'UTF8') WHERE id = $1`, jobs[0].ID)
			if u := e.q(t, "SELECT job_unknown::text FROM pipeline_lanes WHERE job_id = $1", jobs[0].ID); u != "true" {
				t.Fatalf("the lane's job_unknown after a short body is %s, want true", u)
			}
			e.pass(t, w)
			if st := e.q(t, "SELECT string_agg(sent_state, ',' ORDER BY subject) FROM pipeline_member_sent"); st != "maybe_firing,maybe_firing" {
				t.Errorf("the receiver holds %q, want both maybe_firing", st)
			}
			e.pass(t, w)
			jobs = e.metaJobs(t)
			if len(jobs) != 2 || len(jobs[1].N.Alerts) != 2 {
				t.Errorf("%d meta jobs, want the two firings sent again", len(jobs))
			}
		})
	}
}

// TestWatchdogVisitOrderStuckFirst (#577 review r2 #1): the organisation first in the order times
// out on every visit. Its attempt moves it behind the others, so every later organisation is
// visited, and it is still retried on every pass.
func TestWatchdogVisitOrderStuckFirst(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			for range 4 {
				e.exec(t, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, 'Org')", uuid.New(), "org-"+uuid.NewString()[:8])
			}
			stuck := core.OrgID(uuid.MustParse(e.q(t, "SELECT id::text FROM orgs WHERE deleted_at IS NULL ORDER BY id LIMIT 1")))
			w, err := New(Options{DB: e.db, Bootstrap: e.org, DeliveryEnabled: true, MinRevisit: time.Nanosecond, PassBudget: 1500 * time.Millisecond,
				VisitTimeout: 500 * time.Millisecond,
				Registerer:   prometheus.NewRegistry()})
			if err != nil {
				t.Fatal(err)
			}
			var attempts atomic.Int64
			w.hooks.afterInput = func(ctx context.Context, org core.OrgID) {
				if org == stuck {
					attempts.Add(1)
					<-ctx.Done() // the visit runs out of its time
				}
			}
			const passes = 4
			for range passes {
				_ = w.Pass(itestCtx(t)) // over budget: an error is expected
			}
			if n := e.n(t, "SELECT count(*) FROM orgs o WHERE o.deleted_at IS NULL AND o.id <> $1 AND NOT EXISTS (SELECT 1 FROM pipeline_notify_state s WHERE s.org_id = o.id AND s.checked_at IS NOT NULL)",
				uuid.UUID(stuck)); n != 0 {
				t.Errorf("%d organisations behind a stuck first one never visited across %d passes, want 0", n, passes)
			}
			if a := attempts.Load(); a != passes {
				t.Errorf("the stuck organisation was attempted %d times in %d passes, want every pass", a, passes)
			}
		})
	}
}

// TestMetaUnreadableBody (#577 review r2 #2): a delivered meta body that is not JSON, has no
// alerts member, or whose alerts is not an array marks the outcome unknown; the members stay
// pending (maybe_firing, sent again).
func TestMetaUnreadableBody(t *testing.T) {
	bodies := map[string]string{
		"malformed":     `{"version":"4","alerts":[`,
		"no alerts":     `{"version":"4"}`,
		"alerts object": `{"version":"4","alerts":{"0":{"status":"firing"}}}`,
	}
	for _, c := range storetest.Clusters(t) {
		for name, body := range bodies {
			t.Run(c.Name+"/"+name, func(t *testing.T) {
				e := newEnv(t, c)
				rc := newRecv(t)
				e.fallback(t, "fb", rc)
				e.lagRule(t, "lag-1")
				w := e.watchdog(t)
				e.pass(t, w)
				jobs := e.metaJobs(t)
				if len(jobs) != 1 {
					t.Fatalf("%d meta jobs, want 1", len(jobs))
				}
				e.exec(t, `UPDATE delivery_jobs SET status = 'delivered', done_at = now(), attempt = 1, body = convert_to($2, 'UTF8') WHERE id = $1`,
					jobs[0].ID, body)
				if u := e.q(t, "SELECT job_outcome || ' ' || job_unknown::text FROM pipeline_lanes WHERE job_id = $1", jobs[0].ID); u != "delivered true" {
					t.Fatalf("the lane's outcome after an unreadable body is %q, want delivered and unknown", u)
				}
				e.pass(t, w)
				if st := e.q(t, "SELECT string_agg(sent_state, ',') FROM pipeline_member_sent"); st != StateMaybeFiring {
					t.Errorf("the receiver holds %q, want maybe_firing", st)
				}
				e.pass(t, w)
				if jobs = e.metaJobs(t); len(jobs) != 2 || len(jobs[1].N.Alerts) != 1 {
					t.Errorf("%d meta jobs, want the firing sent again", len(jobs))
				}
			})
		}
	}
}
