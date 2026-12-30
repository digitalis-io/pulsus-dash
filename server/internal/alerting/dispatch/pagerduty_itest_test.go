//go:build itest

package dispatch

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The PagerDuty handoff itests (#754): one incident per integration and lineage; a newer
// notification of a lane supersedes an older unsent one; a notification waits while an earlier one
// of its lane is in flight; a retired lineage's incident is resolved; deliberate edits behave as
// documented.

// pdMsgSuperseded is the last_error of a job a newer notification of its lane superseded.
const pdMsgSuperseded = "superseded: newer notification"

// pdContacts is a contact-point service over the env, as the API uses.
func (e *henv) pdContacts() *contacts.Service {
	return contacts.New(e.db, e.sec, e.logger, true, templates.New())
}

// pdInteg is a pagerduty integration uid with the routing key key.
func pdInteg(uid, key string) map[string]any {
	return map[string]any{"uid": uid, "kind": "pagerduty", "settings": map[string]any{"routingKey": map[string]string{"value": key}}}
}

// pdBody is a contact point's API body.
func pdBody(t *testing.T, uid string, def bool, delivery map[string]any, integs ...map[string]any) []byte {
	t.Helper()
	d := map[string]any{"retries": 2, "timeoutSeconds": 10, "sendResolved": true}
	for k, v := range delivery {
		d[k] = v
	}
	b, err := json.Marshal(map[string]any{"uid": uid, "name": uid, "isDefault": def, "delivery": d, "integrations": integs})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// pdCreate creates a contact point through the service and returns its id.
func (e *henv) pdCreate(t *testing.T, svc *contacts.Service, uid string, def bool, delivery map[string]any, integs ...map[string]any) uuid.UUID {
	t.Helper()
	if _, err := svc.CreateContactPoint(itestCtx(t), rcOf(e.org), pdBody(t, uid, def, delivery, integs...)); err != nil {
		t.Fatalf("create %s: %v", uid, err)
	}
	return uuid.MustParse(e.q("SELECT id::text FROM contact_points WHERE org_id = $1 AND uid = $2", uuid.UUID(e.org), uid))
}

// pdSave saves the contact point at version v through the service.
func (e *henv) pdSave(t *testing.T, svc *contacts.Service, uid string, v int64, def bool, delivery map[string]any, integs ...map[string]any) {
	t.Helper()
	if _, err := svc.SaveContactPoint(itestCtx(t), rcOf(e.org), uid, v, pdBody(t, uid, def, delivery, integs...)); err != nil {
		t.Fatalf("save %s: %v", uid, err)
	}
}

// waitFor polls cond for 30 s.
func waitCond(t *testing.T, what string, cond func() bool) {
	t.Helper()
	end := time.Now().Add(30 * time.Second)
	for !cond() {
		if time.Now().After(end) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

// waitEvents waits until r received n events.
func waitEvents(t *testing.T, r *notifytest.EventsRoute, n int, what string) []notifytest.Event {
	t.Helper()
	waitCond(t, what+" ("+actions(r.Events())+")", func() bool { return len(r.Events()) >= n })
	return r.Events()
}

// actions lists the events' actions.
func actions(evs []notifytest.Event) string {
	out := make([]string, 0, len(evs))
	for _, ev := range evs {
		out = append(out, ev.Action)
	}
	return strings.Join(out, ",")
}

// pending is the number of the organisation's pending jobs.
func (e *henv) pendingJobs(t *testing.T) int {
	return e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL", uuid.UUID(e.org))
}

// settle waits until no job of the organisation is pending, then a moment more.
func (e *henv) settle(t *testing.T) {
	t.Helper()
	waitCond(t, "no pending job", func() bool { return e.pendingJobs(t) == 0 })
	time.Sleep(200 * time.Millisecond)
}

// dueNow makes the organisation's deferred jobs due now (a long Retry-After is not waited for).
func (e *henv) dueNow() {
	_, _ = e.super.Rows(`UPDATE delivery_jobs SET due_at = now() WHERE org_id = $1 AND done_at IS NULL AND due_at > now()
		AND due_at < 'infinity'`, uuid.UUID(e.org))
}

// jobOutcomes lists the organisation's pagerduty jobs as status/last_error in creation order.
func (e *henv) jobOutcomes(t *testing.T) string {
	return e.q(`SELECT coalesce(string_agg(payload->>'status' || ':' || status || ':' || coalesce(last_error, ''), ' | ' ORDER BY created_at, id), '')
		FROM delivery_jobs WHERE org_id = $1 AND integration_kind = 'pagerduty'`, uuid.UUID(e.org))
}

// pdDefault seeds the default contact point with one pagerduty integration of key.
func (e *henv) pdDefault(t *testing.T, key string, timeoutSeconds int) uuid.UUID {
	t.Helper()
	return notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Name: "pd", UID: "pd", Retries: 3, Default: true,
		TimeoutSeconds: timeoutSeconds, Hook: notifytest.Hook{Kind: "pagerduty", RoutingKey: key}})
}

// fireResolveLegacy fires rule r's series 1 at t0 and passes to its first notification.
func (e *henv) fireLegacy(t *testing.T, d *Dispatcher, w writer, r uuid.UUID, t0 time.Time) {
	t.Helper()
	e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
	e.passTimes(t, d, w, t0, 0, ms2(200))
}

// resolveLegacy resolves rule r's series 1 at at and passes to its all_resolved notification.
func (e *henv) resolveLegacy(t *testing.T, d *Dispatcher, w writer, r uuid.UUID, at time.Time) {
	t.Helper()
	e.emit(t, e.org, r, 1, "resolved", at, time.Time{})
	e.passTimes(t, d, w, at, ms2(200), ms2(1200))
}

// TestPagerDutyRetryingTriggerSuperseded (#754): the trigger answers 503 with a one-hour
// Retry-After; the group resolves meanwhile. The resolve is sent at once (nothing in flight), and
// the trigger, when due again, is superseded and never sent again.
func TestPagerDutyRetryingTriggerSuperseded(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			svc := notifytest.PagerDutyEvents().NewRoute(t, func(i int) (int, string) {
				if i == 0 {
					return http.StatusServiceUnavailable, "3600"
				}
				return 0, ""
			})
			e.pdDefault(t, svc.Key, 10)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitEvents(t, svc, 1, "the trigger's first attempt")
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			waitEvents(t, svc, 2, "the resolve")
			e.dueNow()
			waitCond(t, "the trigger ends", func() bool { return e.pendingJobs(t) == 0 })
			time.Sleep(300 * time.Millisecond)
			if got := actions(svc.Events()); got != "trigger,resolve" {
				t.Errorf("events %s, want trigger,resolve (the retrying trigger never resent)", got)
			}
			if got := e.jobOutcomes(t); got != "firing:expired:"+pdMsgSuperseded+" | resolved:delivered:" {
				t.Errorf("jobs %s, want the trigger superseded and the resolve delivered", got)
			}
			// The superseded trigger failed an attempt (503), but its newer resolve was delivered: an
			// old failure never counts after a newer success.
			if got := e.triggerOutcome(t); got != "" {
				t.Errorf("the superseded trigger's outcome %q, want none (the resolve was delivered)", got)
			}
		})
	}
}

// TestPagerDutyResolveWaitsForInFlightTrigger (#754): the trigger's request is in flight (the
// service answers after 3 s) when the resolve is due: the resolve is held and reaches the service
// only after the trigger was answered.
func TestPagerDutyResolveWaitsForInFlightTrigger(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			svc := notifytest.PagerDutyEvents().NewRoute(t, nil)
			svc.SetDelay(func(i int) time.Duration {
				if i == 0 {
					return 3 * time.Second
				}
				return 0
			})
			e.pdDefault(t, svc.Key, 10)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitEvents(t, svc, 1, "the trigger")
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			evs := waitEvents(t, svc, 2, "the resolve")
			e.settle(t)
			if got := actions(evs); got != "trigger,resolve" {
				t.Fatalf("events %s", got)
			}
			if evs[1].At.Before(evs[0].Done) {
				t.Errorf("the resolve arrived %v before the trigger was answered", evs[0].Done.Sub(evs[1].At))
			}
			if inc := svc.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("incidents %+v, want one, resolved", inc)
			}
		})
	}
}

// TestPagerDutyLostWorker (#754): the worker that marked the trigger dies before sending it; the
// resolve waits while the trigger's claim lives, is sent once it expired, and the trigger's resend
// is superseded: the service never gets the trigger after the resolve.
func TestPagerDutyLostWorker(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			var killed atomic.Bool
			e := newEnv(t, c, func(o *envOptions) {
				o.worker = func(wo *notify.Options) {
					notify.SetHooks(wo, func(p notify.HookPoint, _ *notify.HookInfo) bool {
						return p != notify.HookAfterMark || !killed.CompareAndSwap(false, true)
					}, nil)
				}
			})
			svc := notifytest.PagerDutyEvents().NewRoute(t, nil)
			e.pdDefault(t, svc.Key, 1)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitCond(t, "the trigger marked and lost", killed.Load)
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			time.Sleep(2 * time.Second)
			if n := len(svc.Events()); n != 0 {
				t.Errorf("%d events while the marked trigger's claim lives (%s), want 0", n, actions(svc.Events()))
			}
			waitEvents(t, svc, 1, "the resolve after the claim expired")
			e.dueNow()
			e.settle(t)
			if got := actions(svc.Events()); got != "resolve" {
				t.Errorf("events %s, want resolve only (the lost trigger superseded)", got)
			}
			if got := e.jobOutcomes(t); !strings.HasPrefix(got, "firing:expired:"+pdMsgSuperseded) {
				t.Errorf("jobs %s, want the trigger superseded", got)
			}
			// Its only attempt was lost (an unknown outcome): no health outcome.
			if n := e.n(t, `SELECT count(*) FROM pipeline_integration_outcomes o JOIN delivery_jobs j ON j.org_id = o.org_id AND j.id = o.job_id
				WHERE o.org_id = $1 AND j.payload->>'status' = 'firing'`, uuid.UUID(e.org)); n != 0 {
				t.Errorf("the lost, superseded trigger has %d outcomes, want 0", n)
			}
		})
	}
}

// TestPagerDutyTokenHold (#754): one send per 5 s; a second trigger (new alerts) waits for its
// token when the group resolves: the waiting trigger is superseded, and the resolve is sent.
func TestPagerDutyTokenHold(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			svc := notifytest.PagerDutyEvents().NewRoute(t, nil)
			cp := e.pdDefault(t, svc.Key, 10)
			e.activate(t)
			e.limit(t, cp, 1, 5)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitEvents(t, svc, 1, "the first trigger")
			e.emit(t, e.org, r, 2, "firing", t0.Add(time.Second), time.Time{})
			e.passTimes(t, d, w, t0, ms2(1200), ms2(2200))
			e.emit(t, e.org, r, 1, "resolved", t0.Add(3*time.Second), time.Time{})
			e.emit(t, e.org, r, 2, "resolved", t0.Add(3*time.Second), time.Time{})
			e.passTimes(t, d, w, t0, ms2(3200), ms2(4200))
			e.settle(t)
			if got := actions(svc.Events()); got != "trigger,resolve" {
				t.Errorf("events %s, want trigger,resolve (the token-held trigger superseded)", got)
			}
			if inc := svc.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("incidents %+v, want one, resolved", inc)
			}
		})
	}
}

// TestPagerDutyRerouteAwayAndBack (#754): A, then B, then A again: each retirement resolves the
// old lineage's incident at its integration; the return to A opens a new incident (a new dedup
// key) and no resolve closes another lineage's incident.
func TestPagerDutyRerouteAwayAndBack(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			stub := notifytest.PagerDutyEvents()
			a, b := stub.NewRoute(t, nil), stub.NewRoute(t, nil)
			svc := e.pdContacts()
			e.pdCreate(t, svc, "pd-a", false, nil, pdInteg("pd", a.Key))
			e.pdCreate(t, svc, "pd-b", false, nil, pdInteg("pd", b.Key))
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			tree := func(rcv string) string { return `{"receiver":"` + rcv + `","groupWait":"1s","groupInterval":"1s"}` }
			e.route(t, d, w, e.org, tree("pd-a"))
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			waitEvents(t, a, 1, "A's first trigger")
			e.clock.Set(t0.Add(time.Minute))
			e.route(t, d, w, e.org, tree("pd-b"))
			e.passTimes(t, d, w, t0, time.Minute+10*time.Second, time.Minute+20*time.Second)
			waitEvents(t, a, 2, "A's resolve")
			waitEvents(t, b, 1, "B's trigger")
			e.clock.Set(t0.Add(2 * time.Minute))
			e.route(t, d, w, e.org, tree("pd-a"))
			e.passTimes(t, d, w, t0, 2*time.Minute+10*time.Second, 2*time.Minute+20*time.Second)
			waitEvents(t, b, 2, "B's resolve")
			waitEvents(t, a, 3, "A's second trigger")
			e.emitL(t, e.org, r, 1, "resolved", t0.Add(3*time.Minute), map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, 3*time.Minute+10*time.Second, 3*time.Minute+20*time.Second)
			waitEvents(t, a, 4, "A's second resolve")
			e.settle(t)
			ae, be := a.Events(), b.Events()
			if actions(ae) != "trigger,resolve,trigger,resolve" || actions(be) != "trigger,resolve" {
				t.Fatalf("A %s, B %s", actions(ae), actions(be))
			}
			if ae[0].Dedup != ae[1].Dedup || ae[2].Dedup != ae[3].Dedup || ae[0].Dedup == ae[2].Dedup || be[0].Dedup != be[1].Dedup {
				t.Errorf("dedup keys A %s %s %s %s, B %s %s: want each lineage its own", ae[0].Dedup[:8], ae[1].Dedup[:8], ae[2].Dedup[:8],
					ae[3].Dedup[:8], be[0].Dedup[:8], be[1].Dedup[:8])
			}
			for name, r := range map[string]*notifytest.EventsRoute{"A": a, "B": b} {
				for _, inc := range r.Incidents() {
					if !inc.Resolved {
						t.Errorf("%s: incident %+v open", name, inc)
					}
				}
			}
			if got := e.q(`SELECT coalesce(string_agg(payload->>'reason', ',' ORDER BY created_at, id), '') FROM delivery_jobs WHERE org_id = $1
				AND payload->>'status' = 'resolved'`, uuid.UUID(e.org)); got != "emptied,emptied,all_resolved" {
				t.Errorf("resolve reasons %s, want emptied,emptied,all_resolved (a re-route moves the alerts to another group)", got)
			}
		})
	}
}

// TestPagerDutyRuleStopsNotifying (#754): a rule that stops notifying while its incident is open
// retires its group's lineage: the incident is resolved (reason retired).
func TestPagerDutyRuleStopsNotifying(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			pd := notifytest.PagerDutyEvents().NewRoute(t, nil)
			e.pdDefault(t, pd.Key, 10)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitEvents(t, pd, 1, "the trigger")
			e.oldRuleVersion(t, e.org, r, map[string]any{"notify": false})
			e.passTimes(t, d, w, t0, ms2(1200), ms2(2200))
			waitEvents(t, pd, 2, "the resolve of the retired lineage")
			e.settle(t)
			if inc := pd.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("incidents %+v, want one, resolved", inc)
			}
			if got := e.q(`SELECT coalesce(string_agg(payload->>'reason', ','), '') FROM delivery_jobs WHERE org_id = $1
				AND payload->>'status' = 'resolved'`, uuid.UUID(e.org)); got != "retired" {
				t.Errorf("resolve reasons %s, want retired", got)
			}
		})
	}
}

// TestPagerDutyNeverDeliveredTrigger (#754): the trigger is refused (400) and the group is then
// re-routed: the retirement resolve reaches a key PagerDuty never opened, is answered 202 and is
// delivered; the integration's health ends healthy.
func TestPagerDutyNeverDeliveredTrigger(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			stub := notifytest.PagerDutyEvents()
			a := stub.NewRoute(t, func(i int) (int, string) {
				if i == 0 {
					return http.StatusBadRequest, ""
				}
				return 0, ""
			})
			b := stub.NewRoute(t, nil)
			svc := e.pdContacts()
			e.pdCreate(t, svc, "pd-a", false, nil, pdInteg("pd", a.Key))
			e.pdCreate(t, svc, "pd-b", false, nil, pdInteg("pd", b.Key))
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"pd-a","groupWait":"1s","groupInterval":"1s"}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			waitEvents(t, a, 1, "the refused trigger")
			e.clock.Set(t0.Add(time.Minute))
			e.route(t, d, w, e.org, `{"receiver":"pd-b","groupWait":"1s","groupInterval":"1s"}`)
			e.passTimes(t, d, w, t0, time.Minute+10*time.Second, time.Minute+20*time.Second)
			waitEvents(t, a, 2, "the retirement resolve")
			e.settle(t)
			if len(a.Incidents()) != 0 {
				t.Errorf("A incidents %+v, want none", a.Incidents())
			}
			if got := e.q(`SELECT coalesce(string_agg(status, ','), '') FROM delivery_jobs j JOIN contact_points c ON c.org_id = j.org_id
				AND c.id = j.contact_point_id WHERE j.org_id = $1 AND c.uid = 'pd-a' AND j.payload->>'status' = 'resolved'`, uuid.UUID(e.org)); got != "delivered" {
				t.Errorf("A's resolve %s, want delivered", got)
			}
			if n := e.n(t, `SELECT coalesce((SELECT consecutive_failures FROM pipeline_integration_health h JOIN contact_points c ON c.org_id = h.org_id
				AND c.id = h.contact_point_id WHERE h.org_id = $1 AND c.uid = 'pd-a'), 0)`, uuid.UUID(e.org)); n != 0 {
				t.Errorf("A has %d consecutive failures after the delivered resolve, want 0", n)
			}
		})
	}
}

// TestPagerDutyMixedWithEmail (#754): pagerduty and email on one contact point. The email gets
// today's messages; an integration-list edit while firing retires the lineage: the email gets
// today's new first, the pagerduty incident is resolved and a new one opened; the alert's
// resolution closes the new one.
func TestPagerDutyMixedWithEmail(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			pd := notifytest.PagerDutyEvents().NewRoute(t, nil)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
			mail := map[string]any{"uid": "mail", "kind": "email", "settings": map[string]any{"host": "127.0.0.1", "port": int(srv.Port),
				"security": "none", "from": "alerts@example.test", "to": []any{"ops@example.test"}}}
			svc := e.pdContacts()
			e.pdCreate(t, svc, "mixed", true, nil, pdInteg("pd", pd.Key), mail)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitEvents(t, pd, 1, "the trigger")
			waitCond(t, "the first mail", func() bool { return len(srv.Data()) >= 1 })
			hook := map[string]any{"uid": "hook", "kind": "webhook", "settings": map[string]any{"url": map[string]string{"value": e.rc.URL + "/mixed"}}}
			keepPD := map[string]any{"uid": "pd", "kind": "pagerduty", "settings": map[string]any{}}
			keepMail := map[string]any{"uid": "mail", "kind": "email", "settings": mail["settings"]}
			e.pdSave(t, svc, "mixed", 1, true, nil, keepPD, keepMail, hook)
			e.passTimes(t, d, w, t0, ms2(1200), ms2(2200))
			waitEvents(t, pd, 3, "the old incident's resolve and the new trigger")
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			waitEvents(t, pd, 4, "the new incident's resolve")
			e.settle(t)
			// The old lineage's resolve and the new lineage's trigger concern different incidents (two
			// order lanes): either may arrive first. Per incident, the trigger comes before its resolve.
			evs := pd.Events()
			byKey := map[string][]string{}
			var keys []string
			for _, ev := range evs {
				if _, ok := byKey[ev.Dedup]; !ok {
					keys = append(keys, ev.Dedup)
				}
				byKey[ev.Dedup] = append(byKey[ev.Dedup], ev.Action)
			}
			if len(evs) != 4 || len(keys) != 2 {
				t.Fatalf("pagerduty events %s over %d keys, want 4 over 2", actions(evs), len(keys))
			}
			for _, k := range keys {
				if got := strings.Join(byKey[k], ","); got != "trigger,resolve" {
					t.Errorf("incident %s: %s, want trigger,resolve", k[:8], got)
				}
			}
			for _, inc := range pd.Incidents() {
				if !inc.Resolved {
					t.Errorf("incident %+v open", inc)
				}
			}
			if n := len(srv.Data()); n != 3 {
				t.Errorf("%d mails, want 3 (first, first on the new lineage, resolved)", n)
			}
		})
	}
}

// TestPagerDutyTwoIntegrationsOneService (#754): two pagerduty integrations with the same routing
// key open two incidents (one per integration) and each closes its own.
func TestPagerDutyTwoIntegrationsOneService(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			pd := notifytest.PagerDutyEvents().NewRoute(t, nil)
			svc := e.pdContacts()
			e.pdCreate(t, svc, "twice", true, nil, pdInteg("pd1", pd.Key), pdInteg("pd2", pd.Key))
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitEvents(t, pd, 2, "both triggers")
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			waitEvents(t, pd, 4, "both resolves")
			e.settle(t)
			inc := pd.Incidents()
			if len(inc) != 2 || inc[0].Dedup == inc[1].Dedup || !inc[0].Resolved || !inc[1].Resolved {
				t.Errorf("incidents %+v, want two, each resolved", inc)
			}
		})
	}
}

// TestPagerDutyFailoverBetweenTriggerAndResolve (#754): a new leader decides the resolution: the
// resolve carries the trigger's dedup key and closes its incident.
func TestPagerDutyFailoverBetweenTriggerAndResolve(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			pd := notifytest.PagerDutyEvents().NewRoute(t, nil)
			e.pdDefault(t, pd.Key, 10)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitEvents(t, pd, 1, "the trigger")
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.resolveLegacy(t, d2, w2, r, t0.Add(5*time.Second))
			evs := waitEvents(t, pd, 2, "the resolve")
			e.settle(t)
			if evs[0].Dedup != evs[1].Dedup {
				t.Errorf("the resolve's dedup key differs from the trigger's")
			}
			if inc := pd.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("incidents %+v, want one, resolved", inc)
			}
		})
	}
}

// TestPagerDutyReKeyDocumented (#754, the documented outcome): a routing-key change while an
// incident is open does not retire the lineage: the old key's incident stays open (resolved in
// PagerDuty by the operator), and the group's resolve goes to the new key, where it is a no-op.
func TestPagerDutyReKeyDocumented(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			stub := notifytest.PagerDutyEvents()
			k1, k2 := stub.NewRoute(t, nil), stub.NewRoute(t, nil)
			svc := e.pdContacts()
			e.pdCreate(t, svc, "pd", true, nil, pdInteg("pd", k1.Key))
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitEvents(t, k1, 1, "the trigger")
			e.settle(t)
			e.pdSave(t, svc, "pd", 1, true, nil, pdInteg("pd", k2.Key))
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			waitEvents(t, k2, 1, "the resolve at the new key")
			e.settle(t)
			if got := actions(k1.Events()); got != "trigger" {
				t.Errorf("K1 events %s, want trigger only", got)
			}
			if inc := k1.Incidents(); len(inc) != 1 || inc[0].Resolved {
				t.Errorf("K1 incidents %+v, want one, open (documented)", inc)
			}
			if got := actions(k2.Events()); got != "resolve" || len(k2.Incidents()) != 0 {
				t.Errorf("K2 events %s incidents %+v, want one no-op resolve", got, k2.Incidents())
			}
		})
	}
}

// pdMsgHeld is the last_error of a job held behind an earlier in-flight job of its lane.
const pdMsgHeld = "waiting for an earlier notification of the group"

// TestPagerDutyOwnerGatedHold (#754, #703): an owner-of-origin group's resolve is held behind its
// in-flight trigger in the gated job's own due field (gate_due_at; due_at stays infinity), then
// sent after the trigger was answered.
func TestPagerDutyOwnerGatedHold(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			o := newOwnerEnv(t, c, ownerOpts{})
			pd := notifytest.PagerDutyEvents().NewRoute(t, nil)
			pd.SetDelay(func(i int) time.Duration {
				if i == 0 {
					return 4 * time.Second
				}
				return 0
			})
			o.pdCreate(t, o.pdContacts(), "pd-o", false, nil, pdInteg("pd", pd.Key))
			o.f.set(o.org, "e1", "pd-o")
			r1 := o.ruleT(t, o.org, "r1", "R1")
			o.fire(t, r1, 1, "firing", 0, "e1")
			o.deadline(t, 11*time.Second)
			waitEvents(t, pd, 1, "the gated trigger")
			o.fire(t, r1, 1, "resolved", 12*time.Second, "e1")
			o.deadline(t, 72*time.Second)
			waitCond(t, "the gated resolve held in gate_due_at", func() bool {
				return o.n(t, `SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND payload->>'status' = 'resolved' AND done_at IS NULL
					AND due_at = 'infinity' AND gate_due_at IS NOT NULL AND last_error = $2`, uuid.UUID(o.org), pdMsgHeld) == 1
			})
			evs := waitEvents(t, pd, 2, "the resolve")
			o.settle(t)
			if evs[1].At.Before(evs[0].Done) {
				t.Errorf("the resolve arrived before the trigger was answered")
			}
			if inc := pd.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("incidents %+v, want one, resolved", inc)
			}
		})
	}
}

// pdInhibitEnv is TestCarriedResolve's setup with cp-a a pagerduty contact point: the warning
// group's A (cluster a) and B (cluster b) fire and open one incident; S (critical, cluster a)
// then inhibits A, and B resolves at t0+20 s, decided at t0+61 s.
func pdInhibitEnv(t *testing.T, c storetest.Cluster) (*henv, *Dispatcher, *twriter, *notifytest.EventsRoute, uuid.UUID, uuid.UUID, time.Time,
	map[string]string) {
	t.Helper()
	e := newEnv(t, c)
	e.cp(t, e.org, "cp-d", true)
	e.cp(t, e.org, "cp-b", false)
	pd := notifytest.PagerDutyEvents().NewRoute(t, nil)
	e.pdCreate(t, e.pdContacts(), "cp-a", false, nil, pdInteg("pd", pd.Key))
	s, tg := e.ruleT(t, e.org, "s", "S"), e.ruleT(t, e.org, "t", "T")
	d, _ := e.dispatcher(t, tt)
	w := e.leader(t)
	t0 := e.clock.Now()
	e.route(t, d, w, e.org, inhTree("", inhR1))
	a, b := map[string]string{"severity": "warning", "cluster": "a"}, map[string]string{"severity": "warning", "cluster": "b"}
	e.emitL(t, e.org, tg, 1, "firing", t0, a)
	e.emitL(t, e.org, tg, 2, "firing", t0, b)
	e.passTimes(t, d, w, t0, 0, time.Second)
	waitEvents(t, pd, 1, "the group's trigger")
	e.emitL(t, e.org, s, 1, "firing", t0.Add(10*time.Second), map[string]string{"severity": "critical", "cluster": "a"})
	e.emitL(t, e.org, tg, 2, "resolved", t0.Add(20*time.Second), b)
	e.passAt(t, d, w, t0.Add(61*time.Second))
	e.settle(t)
	if got := actions(pd.Events()); got != "trigger" {
		t.Fatalf("events %s after B resolved while A is inhibited, want trigger only (A still fires)", got)
	}
	if inc := pd.Incidents(); len(inc) != 1 || inc[0].Resolved {
		t.Fatalf("incidents %+v after B resolved, want one, open", inc)
	}
	return e, d, w, pd, s, tg, t0, a
}

// TestPagerDutyInhibitedMemberKeepsIncident (#754 code review r3 #1): A and B open one incident;
// A is inhibited and B resolves: no resolve (A still fires); the inhibition ends (nothing sent);
// A resolves: one resolve closes the incident.
func TestPagerDutyInhibitedMemberKeepsIncident(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, d, w, pd, s, tg, t0, a := pdInhibitEnv(t, c)
			e.emitL(t, e.org, s, 1, "resolved", t0.Add(70*time.Second), map[string]string{"severity": "critical", "cluster": "a"})
			e.passAt(t, d, w, t0.Add(121*time.Second))
			e.settle(t)
			if got := actions(pd.Events()); got != "trigger" {
				t.Errorf("events %s after the inhibition ended, want trigger only", got)
			}
			e.emitL(t, e.org, tg, 1, "resolved", t0.Add(130*time.Second), a)
			e.passAt(t, d, w, t0.Add(181*time.Second))
			waitEvents(t, pd, 2, "the resolve")
			e.settle(t)
			if got := actions(pd.Events()); got != "trigger,resolve" {
				t.Errorf("events %s, want trigger,resolve", got)
			}
			if inc := pd.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("incidents %+v, want one, resolved", inc)
			}
		})
	}
}

// TestPagerDutyInhibitedMemberResolves (#754 code review r3 #1): A resolves while it is still
// inhibited: exactly one resolve.
func TestPagerDutyInhibitedMemberResolves(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, d, w, pd, _, tg, t0, a := pdInhibitEnv(t, c)
			e.emitL(t, e.org, tg, 1, "resolved", t0.Add(80*time.Second), a)
			e.passAt(t, d, w, t0.Add(121*time.Second))
			waitEvents(t, pd, 2, "the resolve")
			e.settle(t)
			if got := actions(pd.Events()); got != "trigger,resolve" {
				t.Errorf("events %s, want trigger,resolve", got)
			}
			if inc := pd.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("incidents %+v, want one, resolved", inc)
			}
		})
	}
}

// TestPagerDutyRetiredWhileCarried: the route moves to cp-b while A is carried (told, still firing, inhibited). Nobody
// hears of A at cp-b yet, so its incident stays open; when the inhibition ends, A is told there and the
// incident is resolved, once.
func TestPagerDutyRetiredWhileCarried(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, d, w, pd, s, _, t0, _ := pdInhibitEnv(t, c)
			e.clock.Set(t0.Add(90 * time.Second))
			e.route(t, d, w, e.org, strings.Replace(inhTree("", inhR1), `"receiver":"cp-a"`, `"receiver":"cp-b"`, 1))
			e.passTimes(t, d, w, t0, 121*time.Second, 181*time.Second)
			e.settle(t)
			if got := actions(pd.Events()); got != "trigger" {
				t.Errorf("events %s while A is inhibited, want trigger only", got)
			}
			e.emitL(t, e.org, s, 1, "resolved", t0.Add(190*time.Second), map[string]string{"severity": "critical", "cluster": "a"})
			e.passTimes(t, d, w, t0, 241*time.Second, 301*time.Second)
			waitEvents(t, pd, 2, "the retirement resolve")
			e.settle(t)
			if got := actions(pd.Events()); got != "trigger,resolve" {
				t.Errorf("events %s, want trigger,resolve", got)
			}
			if inc := pd.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("incidents %+v, want one, resolved", inc)
			}
			if js := to(e.sent(t, e.org), "cp-b"); len(js) != 1 || js[0].N.Reason != "first" {
				t.Errorf("cp-b heard %s, want a first with A", summary(js))
			}
		})
	}
}

// TestPagerDutyRoutedRuleStopsNotifying (#754 code review r3 #2): in a routed organisation a rule
// that stops notifying retires no lineage: nothing is sent and the incident stays open until the
// alert ends, which resolves it (reason emptied).
func TestPagerDutyRoutedRuleStopsNotifying(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			pd := notifytest.PagerDutyEvents().NewRoute(t, nil)
			e.pdCreate(t, e.pdContacts(), "pd-a", false, nil, pdInteg("pd", pd.Key))
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"pd-a","groupWait":"1s","groupInterval":"1s"}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			waitEvents(t, pd, 1, "the trigger")
			e.oldRuleVersion(t, e.org, r, map[string]any{"notify": false})
			e.passTimes(t, d, w, t0, 20*time.Second, 30*time.Second)
			e.settle(t)
			if got := actions(pd.Events()); got != "trigger" {
				t.Errorf("events %s after notify off, want trigger only (no lineage retired)", got)
			}
			e.emitL(t, e.org, r, 1, "resolved", t0.Add(40*time.Second), map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, 50*time.Second, 60*time.Second)
			waitEvents(t, pd, 2, "the resolve when the alert ended")
			e.settle(t)
			if inc := pd.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("incidents %+v, want one, resolved", inc)
			}
			if got := e.q(`SELECT coalesce(string_agg(payload->>'reason', ','), '') FROM delivery_jobs WHERE org_id = $1
				AND payload->>'status' = 'resolved'`, uuid.UUID(e.org)); got != "emptied" {
				t.Errorf("resolve reasons %s, want emptied", got)
			}
		})
	}
}

// triggerOutcome lists the health outcomes of the organisation's firing pagerduty jobs.
func (e *henv) triggerOutcome(t *testing.T) string {
	return e.q(`SELECT coalesce(string_agg(o.outcome, ',' ORDER BY o.at), '') FROM pipeline_integration_outcomes o
		JOIN delivery_jobs j ON j.org_id = o.org_id AND j.id = o.job_id WHERE o.org_id = $1 AND j.payload->>'status' = 'firing'`,
		uuid.UUID(e.org))
}

// TestPagerDutySupersededFailureCounts (#754 code review r4 #1): the trigger answers 503 with a
// one-hour Retry-After and its resolve fails (400): when the trigger is then superseded, its own
// failed attempt counts, since no newer job of its lane was delivered.
func TestPagerDutySupersededFailureCounts(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			svc := notifytest.PagerDutyEvents().NewRoute(t, func(i int) (int, string) {
				if i == 0 {
					return http.StatusServiceUnavailable, "3600"
				}
				return http.StatusBadRequest, ""
			})
			e.pdDefault(t, svc.Key, 10)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitEvents(t, svc, 1, "the trigger's first attempt")
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			waitEvents(t, svc, 2, "the refused resolve")
			e.dueNow()
			waitCond(t, "the trigger ends", func() bool { return e.pendingJobs(t) == 0 })
			if got := e.jobOutcomes(t); got != "firing:expired:"+pdMsgSuperseded+" | resolved:failed:send failed: receiver answered HTTP 400" {
				t.Errorf("jobs %s, want the trigger superseded and the resolve failed", got)
			}
			if got := e.triggerOutcome(t); got != "failed" {
				t.Errorf("the superseded trigger's outcome %q, want failed (no newer job delivered)", got)
			}
		})
	}
}

// TestPagerDutyCarriedPartialResolveWithEmail (#754 code review r4): pagerduty and email on one
// contact point; A is inhibited while B resolves: the email gets its message (B resolved), and the
// incident stays open; A's end resolves it.
func TestPagerDutyCarriedPartialResolveWithEmail(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-d", true)
			pd := notifytest.PagerDutyEvents().NewRoute(t, nil)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
			mail := map[string]any{"uid": "mail", "kind": "email", "settings": map[string]any{"host": "127.0.0.1", "port": int(srv.Port),
				"security": "none", "from": "alerts@example.test", "to": []any{"ops@example.test"}}}
			e.pdCreate(t, e.pdContacts(), "cp-a", false, nil, pdInteg("pd", pd.Key), mail)
			s, tg := e.ruleT(t, e.org, "s", "S"), e.ruleT(t, e.org, "t", "T")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, inhTree("", inhR1))
			a, b := map[string]string{"severity": "warning", "cluster": "a"}, map[string]string{"severity": "warning", "cluster": "b"}
			e.emitL(t, e.org, tg, 1, "firing", t0, a)
			e.emitL(t, e.org, tg, 2, "firing", t0, b)
			e.passTimes(t, d, w, t0, 0, time.Second)
			waitEvents(t, pd, 1, "the group's trigger")
			waitCond(t, "the first mail", func() bool { return len(srv.Data()) >= 1 })
			e.emitL(t, e.org, s, 1, "firing", t0.Add(10*time.Second), map[string]string{"severity": "critical", "cluster": "a"})
			e.emitL(t, e.org, tg, 2, "resolved", t0.Add(20*time.Second), b)
			e.passAt(t, d, w, t0.Add(61*time.Second))
			waitCond(t, "the some_resolved mail", func() bool { return len(srv.Data()) >= 2 })
			e.settle(t)
			if got := actions(pd.Events()); got != "trigger" {
				t.Errorf("pagerduty events %s after B resolved, want trigger only", got)
			}
			if inc := pd.Incidents(); len(inc) != 1 || inc[0].Resolved {
				t.Errorf("incidents %+v, want one, open", inc)
			}
			e.emitL(t, e.org, tg, 1, "resolved", t0.Add(80*time.Second), a)
			e.passAt(t, d, w, t0.Add(121*time.Second))
			waitEvents(t, pd, 2, "the resolve")
			waitCond(t, "the all_resolved mail", func() bool { return len(srv.Data()) >= 3 })
			e.settle(t)
			if inc := pd.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("incidents %+v, want one, resolved", inc)
			}
			if n := len(srv.Data()); n != 3 {
				t.Errorf("%d mails, want 3 (first, some_resolved, all_resolved)", n)
			}
		})
	}
}
