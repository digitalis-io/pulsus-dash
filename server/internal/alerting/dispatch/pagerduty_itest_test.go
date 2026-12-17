//go:build itest

package dispatch

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The PagerDuty resolve handoff itests (#754 code review r1 #1): an incident a trigger opened is
// resolved at the service that received the trigger when the alert group is re-routed, when the
// integration's routing key changes, and when the integration is removed or disabled, never
// leaving it open and never sending a stale resolve to the new service.

// pdContacts is a contact-point service over the env, as the API uses.
func (e *henv) pdContacts() *contacts.Service {
	return contacts.New(e.db, e.sec, e.logger, true, templates.New())
}

// pdIntegration is a pagerduty integration with uid "pd" and the routing key key.
func pdIntegration(key string, disabled bool) map[string]any {
	return map[string]any{"uid": "pd", "kind": "pagerduty", "disabled": disabled, "settings": map[string]any{"routingKey": map[string]string{"value": key}}}
}

// pdBody is a contact point's API body with the given integrations.
func pdBody(t *testing.T, uid string, def bool, integs ...map[string]any) []byte {
	t.Helper()
	b, err := json.Marshal(map[string]any{"uid": uid, "name": uid, "isDefault": def,
		"delivery": map[string]any{"retries": 2, "timeoutSeconds": 5, "sendResolved": true}, "integrations": integs})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// pdCreate creates a contact point through the service.
func (e *henv) pdCreate(t *testing.T, svc *contacts.Service, uid string, def bool, integs ...map[string]any) {
	t.Helper()
	if _, err := svc.CreateContactPoint(itestCtx(t), rcOf(e.org), pdBody(t, uid, def, integs...)); err != nil {
		t.Fatalf("create %s: %v", uid, err)
	}
}

// pdSave saves the contact point at version v through the service.
func (e *henv) pdSave(t *testing.T, svc *contacts.Service, uid string, v int64, def bool, integs ...map[string]any) {
	t.Helper()
	if _, err := svc.SaveContactPoint(itestCtx(t), rcOf(e.org), uid, v, pdBody(t, uid, def, integs...)); err != nil {
		t.Fatalf("save %s: %v", uid, err)
	}
}

// dueNow makes every pending job of the organisation due now: a deferred send is not waited for.
func (e *henv) dueNow() {
	_, _ = e.super.Rows(`UPDATE delivery_jobs SET due_at = now() WHERE org_id = $1 AND done_at IS NULL AND due_at > now() AND due_at < 'infinity'`,
		uuid.UUID(e.org))
}

// waitEvents waits until r received n events (the pending jobs made due on each poll).
func (e *henv) waitEvents(t *testing.T, r *notifytest.EventsRoute, n int, what string) []notifytest.Event {
	t.Helper()
	end := time.Now().Add(20 * time.Second)
	for {
		e.dueNow()
		evs := r.Events()
		if len(evs) >= n {
			return evs
		}
		if time.Now().After(end) {
			t.Fatalf("%s: %d events %s, want %d", what, len(evs), actions(evs), n)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// actions lists the events' actions.
func actions(evs []notifytest.Event) string {
	s := ""
	for i, ev := range evs {
		if i > 0 {
			s += ","
		}
		s += ev.Action
	}
	return s
}

// settle waits until no job of the organisation is pending (making deferred ones due) and the
// receivers had a moment to answer.
func (e *henv) settle(t *testing.T) {
	t.Helper()
	end := time.Now().Add(20 * time.Second)
	for {
		e.dueNow()
		if e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL", uuid.UUID(e.org)) == 0 {
			time.Sleep(200 * time.Millisecond)
			if e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL", uuid.UUID(e.org)) == 0 {
				return
			}
		}
		if time.Now().After(end) {
			t.Fatalf("jobs still pending: %s", e.q(`SELECT coalesce(string_agg(integration_kind || ':' || status || ':' || coalesce(last_error, ''), '; '), '')
				FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL`, uuid.UUID(e.org)))
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// noStale fails unless every resolve r received follows a trigger of the same dedup key on r.
func noStale(t *testing.T, name string, evs []notifytest.Event) {
	t.Helper()
	triggered := map[string]bool{}
	for i, ev := range evs {
		switch ev.Action {
		case "trigger":
			triggered[ev.Dedup] = true
		case "resolve":
			if !triggered[ev.Dedup] {
				t.Errorf("%s: event %d is a resolve with no trigger of its key before it (%s)", name, i, actions(evs))
			}
		}
	}
}

// TestPagerDutyRerouteResolvesOld (#754 code review r1 #1): a trigger to service A, then the
// policy re-routes the group to service B: A's incident is resolved and B's opened; when the alert
// resolves B's incident is resolved; A gets nothing more.
func TestPagerDutyRerouteResolvesOld(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			stub := notifytest.PagerDutyEvents()
			a, b := stub.NewRoute(t, nil), stub.NewRoute(t, nil)
			svc := e.pdContacts()
			e.pdCreate(t, svc, "pd-a", false, pdIntegration(a.Key, false))
			e.pdCreate(t, svc, "pd-b", false, pdIntegration(b.Key, false))
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"pd-a","groupWait":"1s","groupInterval":"1s"}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			e.waitEvents(t, a, 1, "A's trigger")

			e.clock.Set(t0.Add(time.Minute))
			e.route(t, d, w, e.org, `{"receiver":"pd-b","groupWait":"1s","groupInterval":"1s"}`)
			e.passTimes(t, d, w, t0, time.Minute+10*time.Second, time.Minute+20*time.Second)
			e.waitEvents(t, a, 2, "A's resolve")
			e.waitEvents(t, b, 1, "B's trigger")
			e.settle(t)
			if inc := a.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("A incidents %+v (%s), want one, resolved", inc, actions(a.Events()))
			}
			if inc := b.Incidents(); len(inc) != 1 || inc[0].Resolved {
				t.Errorf("B incidents %+v (%s), want one, open", inc, actions(b.Events()))
			}

			e.emitL(t, e.org, r, 1, "resolved", t0.Add(2*time.Minute), map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, 2*time.Minute+10*time.Second, 2*time.Minute+20*time.Second)
			e.waitEvents(t, b, 2, "B's resolve")
			e.settle(t)
			if inc := b.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("B incidents %+v (%s), want one, resolved", inc, actions(b.Events()))
			}
			if got := actions(a.Events()); got != "trigger,resolve" {
				t.Errorf("A events %s, want trigger,resolve", got)
			}
			noStale(t, "A", a.Events())
			noStale(t, "B", b.Events())
		})
	}
}

// TestPagerDutyKeyChangeResolvesOld (#754 code review r1 #1): a trigger under routing key K1, then
// the integration is saved with key K2 while the alert still fires: K1's incident is resolved (the
// old key stays usable for it), the group triggers at K2 at once, and K2 never gets a resolve for
// an incident it did not open.
func TestPagerDutyKeyChangeResolvesOld(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			stub := notifytest.PagerDutyEvents()
			k1, k2 := stub.NewRoute(t, nil), stub.NewRoute(t, nil)
			svc := e.pdContacts()
			e.pdCreate(t, svc, "pd", true, pdIntegration(k1.Key, false))
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passTimes(t, d, w, t0, 0, ms2(200))
			e.waitEvents(t, k1, 1, "K1's trigger")
			e.settle(t)

			e.pdSave(t, svc, "pd", 1, true, pdIntegration(k2.Key, false))
			e.passTimes(t, d, w, t0, ms2(1200), ms2(2200), ms2(3200))
			e.waitEvents(t, k1, 2, "K1's resolve")
			e.settle(t)
			if inc := k1.Incidents(); len(inc) != 1 || !inc[0].Resolved {
				t.Errorf("K1 incidents %+v (%s), want one, resolved", inc, actions(k1.Events()))
			}
			e.waitEvents(t, k2, 1, "K2's trigger (the incident moved)")
			noStale(t, "K2 while firing", k2.Events())

			e.emit(t, e.org, r, 1, "resolved", t0.Add(4*time.Second), time.Time{})
			e.passTimes(t, d, w, t0, ms2(4200), ms2(5200), ms2(6200))
			e.settle(t)
			noStale(t, "K2", k2.Events())
			for _, inc := range k2.Incidents() {
				if !inc.Resolved {
					t.Errorf("K2 incident %+v open after the alert resolved (%s)", inc, actions(k2.Events()))
				}
			}
			if got := actions(k1.Events()); got != "trigger,resolve" {
				t.Errorf("K1 events %s, want trigger,resolve", got)
			}
			if got := actions(k2.Events()); got != "trigger,resolve" {
				t.Errorf("K2 events %s, want trigger,resolve", got)
			}
		})
	}
}

// TestPagerDutyIntegrationRemovedResolves (#754 code review r1 #1): a trigger, then the pagerduty
// integration is removed from the contact point (its routing key cleared with it): the incident is
// still resolved with the old key. The same for an integration that is disabled.
func TestPagerDutyIntegrationRemovedResolves(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			stub := notifytest.PagerDutyEvents()
			removed, disabled := stub.NewRoute(t, nil), stub.NewRoute(t, nil)
			hook := func(name string) map[string]any {
				return map[string]any{"uid": "hook", "kind": "webhook", "settings": map[string]any{"url": map[string]string{"value": e.rc.URL + "/" + name}}}
			}
			svc := e.pdContacts()
			e.pdCreate(t, svc, "pd-x", false, pdIntegration(removed.Key, false), hook("x"))
			e.pdCreate(t, svc, "pd-y", false, pdIntegration(disabled.Key, false), hook("y"))
			rx, ry := e.ruleT(t, e.org, "x", "X"), e.ruleT(t, e.org, "y", "Y")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"pd-x","groupWait":"1s","groupInterval":"1s","routes":[{"name":"y","matchers":[{"name":"team","op":"=","value":"y"}],"receiver":"pd-y"}]}`)
			e.emitL(t, e.org, rx, 1, "firing", t0, map[string]string{"team": "x"})
			e.emitL(t, e.org, ry, 1, "firing", t0, map[string]string{"team": "y"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			e.waitEvents(t, removed, 1, "the trigger before the removal")
			e.waitEvents(t, disabled, 1, "the trigger before the disable")
			e.settle(t)

			e.pdSave(t, svc, "pd-x", 1, false, hook("x"))
			e.pdSave(t, svc, "pd-y", 1, false, pdIntegration(disabled.Key, true), hook("y"))
			e.passTimes(t, d, w, t0, time.Minute, time.Minute+10*time.Second)
			e.waitEvents(t, removed, 2, "the resolve after the removal")
			e.waitEvents(t, disabled, 2, "the resolve after the disable")
			e.settle(t)
			for name, r := range map[string]*notifytest.EventsRoute{"removed": removed, "disabled": disabled} {
				if inc := r.Incidents(); len(inc) != 1 || !inc[0].Resolved {
					t.Errorf("%s: incidents %+v (%s), want one, resolved", name, inc, actions(r.Events()))
				}
				if got := actions(r.Events()); got != "trigger,resolve" {
					t.Errorf("%s: events %s, want trigger,resolve", name, got)
				}
			}
			if n := e.n(t, "SELECT count(*) FROM secrets WHERE org_id = $1 AND owner_table = 'orgs' AND field LIKE 'retained.%'", uuid.UUID(e.org)); n != 0 {
				t.Errorf("%d retained routing keys left after the resolves, want 0", n)
			}
		})
	}
}

// TestPagerDutySameDestinationKeepsIncident (#754): a contact-point save retires the group's lineage
// while its receiver and destination stay the same; the next lineage's trigger adopts the incident
// within the grace, so the owed resolve is superseded unsent: no resolve, no second incident.
func TestPagerDutySameDestinationKeepsIncident(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			svc := e.pdContacts()
			a := notifytest.PagerDutyEvents().NewRoute(t, nil)
			e.pdCreate(t, svc, "pd-a", false, pdIntegration(a.Key, false))
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"pd-a","groupWait":"1s","groupInterval":"1s"}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			e.waitEvents(t, a, 1, "the first trigger")

			// A save that adds an integration and keeps the routing key is a new receiver revision:
			// the lineage is retired, the PagerDuty destination is the same.
			body, _ := json.Marshal(map[string]any{"uid": "pd-a", "name": "pd-a", "delivery": map[string]any{"retries": 2, "timeoutSeconds": 5,
				"sendResolved": true}, "integrations": []map[string]any{{"uid": "pd", "kind": "pagerduty", "settings": map[string]any{}},
				{"uid": "hook", "kind": "webhook", "settings": map[string]any{"url": map[string]string{"value": e.rc.URL + "/a"}}}}})
			if _, err := svc.SaveContactPoint(itestCtx(t), rcOf(e.org), "pd-a", 1, body); err != nil {
				t.Fatalf("save: %v", err)
			}
			e.passTimes(t, d, w, t0, time.Minute, time.Minute+10*time.Second, time.Minute+20*time.Second)
			if n := e.n(t, `SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND payload ? 'bound'`, uuid.UUID(e.org)); n != 1 {
				t.Fatalf("%d bound resolves queued at the retirement, want 1", n)
			}
			end := time.Now().Add(20 * time.Second)
			for len(a.Events()) < 2 || e.n(t, `SELECT count(*) FROM pagerduty_incidents WHERE org_id = $1 AND state = 'open'`, uuid.UUID(e.org)) != 1 {
				if time.Now().After(end) {
					t.Fatalf("the next lineage's trigger was not delivered and adopted (%s)", actions(a.Events()))
				}
				time.Sleep(50 * time.Millisecond)
			}
			e.settle(t)
			if got := actions(a.Events()); got != "trigger,trigger" {
				t.Errorf("events %s, want trigger,trigger (the incident kept)", got)
			}
			if inc := a.Incidents(); len(inc) != 1 || inc[0].Resolved {
				t.Errorf("incidents %+v, want one, open", inc)
			}
			if got := e.q(`SELECT status || ':' || coalesce(last_error, '') FROM delivery_jobs WHERE org_id = $1 AND payload ? 'bound'`, uuid.UUID(e.org)); got != "expired:superseded: receiver changed" {
				t.Errorf("the owed resolve ended %q, want superseded", got)
			}
		})
	}
}
