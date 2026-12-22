//go:build itest

package dispatch

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// ioInteg is an incidentio integration uid of the source s.
func ioInteg(uid string, s *notifytest.IncidentSource) map[string]any {
	return map[string]any{"uid": uid, "kind": "incidentio", "settings": map[string]any{"url": s.SettingsURL(), "token": map[string]string{"value": s.Token}}}
}

// ioDefault seeds the default contact point with one incidentio integration of s.
func (e *henv) ioDefault(t *testing.T, s *notifytest.IncidentSource) uuid.UUID {
	t.Helper()
	return notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Name: "io", UID: "io", Retries: 3, Default: true,
		TimeoutSeconds: 10, Hook: notifytest.Hook{Kind: "incidentio", URL: s.SettingsURL(), Token: s.Token}})
}

// waitSource waits until s received n events.
func waitSource(t *testing.T, s *notifytest.IncidentSource, n int, what string) []notifytest.Event {
	t.Helper()
	waitCond(t, what+" ("+actions(s.Events())+")", func() bool { return len(s.Events()) >= n })
	return s.Events()
}

// TestIncidentioLifecycle (itest:incidentio-lifecycle, ALR-055, T16-015, #756, plan §4.1 and §4.2):
// an alert group's life at an incident.io source through the dispatcher and the worker.
func TestIncidentioLifecycle(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		// (a) The group ends while its firing event waits for a retry: only the resolve is sent.
		t.Run(c.Name+"/ends while retried", func(t *testing.T) {
			e := newEnv(t, c)
			src := notifytest.IncidentSources().NewSource(t, func(i int) (int, string) {
				if i == 0 {
					return http.StatusServiceUnavailable, "3600"
				}
				return 0, ""
			})
			e.ioDefault(t, src)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitSource(t, src, 1, "the first attempt")
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			waitSource(t, src, 2, "the resolve")
			e.dueNow()
			e.settle(t)
			if got := actions(src.Events()); got != "firing,resolved" {
				t.Errorf("events %s, want firing,resolved (the firing one never resent)", got)
			}
			if a := src.Alerts(); len(a) != 0 {
				t.Errorf("alerts %+v, want none: the only firing event was refused", a)
			}
		})
		// (b) Re-routed: a resolve with a title closes the alert at the old source; the new one opens its own.
		t.Run(c.Name+"/re-routed", func(t *testing.T) {
			e := newEnv(t, c)
			a, b := notifytest.IncidentSources().NewSource(t, nil), notifytest.IncidentSources().NewSource(t, nil)
			svc := e.pdContacts()
			e.pdCreate(t, svc, "io-a", false, nil, ioInteg("io", a))
			e.pdCreate(t, svc, "io-b", false, nil, ioInteg("io", b))
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"io-a","groupWait":"1s","groupInterval":"1s"}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			waitSource(t, a, 1, "A's firing event")
			e.clock.Set(t0.Add(time.Minute))
			e.route(t, d, w, e.org, `{"receiver":"io-b","groupWait":"1s","groupInterval":"1s"}`)
			e.passTimes(t, d, w, t0, time.Minute+10*time.Second, time.Minute+20*time.Second)
			evs := waitSource(t, a, 2, "A's resolve")
			waitSource(t, b, 1, "B's firing event")
			e.settle(t)
			var ev struct {
				Title     string  `json:"title"`
				SourceURL *string `json:"source_url"`
			}
			if err := json.Unmarshal(evs[1].Raw, &ev); err != nil || ev.Title == "" || ev.SourceURL != nil {
				t.Errorf("the retired lineage's resolve %s (%v), want a title and no source_url", evs[1].Raw, err)
			}
			if al := a.Alerts(); len(al) != 1 || !al[0].Resolved {
				t.Errorf("A's alerts %+v, want one, resolved", al)
			}
			if al := b.Alerts(); len(al) != 1 || al[0].Resolved || al[0].Dedup == evs[0].Dedup {
				t.Errorf("B's alerts %+v, want one open under its own key", al)
			}
		})
		// (c) The group fires again after it ended: a second alert under a new key.
		t.Run(c.Name+"/fires again", func(t *testing.T) {
			e := newEnv(t, c)
			src := notifytest.IncidentSources().NewSource(t, nil)
			e.ioDefault(t, src)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitSource(t, src, 1, "the first firing event")
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			waitSource(t, src, 2, "the resolve")
			e.settle(t)
			t1 := t0.Add(time.Minute)
			e.emit(t, e.org, r, 1, "firing", t1, time.Time{})
			e.passTimes(t, d, w, t1, 0, ms2(200), ms2(1200))
			waitSource(t, src, 3, "the second firing event")
			e.settle(t)
			if a := src.Alerts(); len(a) != 2 || !a[0].Resolved || a[1].Resolved || a[0].Dedup == a[1].Dedup {
				t.Errorf("alerts %+v, want the first resolved and a second open under a new key", a)
			}
		})
		// (d) Somebody resolves the alert there: the next repeat opens another under the same key.
		t.Run(c.Name+"/resolved by hand", func(t *testing.T) {
			e := newEnv(t, c)
			src := notifytest.IncidentSources().NewSource(t, nil)
			e.ioDefault(t, src)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: 2 * time.Second})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitSource(t, src, 1, "the firing event")
			e.settle(t)
			src.ResolveByHand()
			e.passTimes(t, d, w, t0, ms2(1200), ms2(2200), ms2(3200))
			waitSource(t, src, 2, "the repeat")
			e.settle(t)
			if a := src.Alerts(); len(a) != 2 || !a[0].Resolved || a[1].Resolved || a[0].Dedup != a[1].Dedup {
				t.Errorf("alerts %+v, want a second one open under the same key", a)
			}
		})
		// (e) Over an active limit three groups wait for their tokens: no digest, an alert each.
		t.Run(c.Name+"/limited", func(t *testing.T) {
			e := newEnv(t, c)
			src := notifytest.IncidentSources().NewSource(t, nil)
			cp := e.ioDefault(t, src)
			e.activate(t)
			e.limit(t, cp, 1, 2)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			for _, uid := range []string{"r1", "r2", "r3"} {
				e.emit(t, e.org, e.rule(t, e.org, uid, nil), 1, "firing", t0, time.Time{})
			}
			e.passTimes(t, d, w, t0, 0, ms2(200))
			waitSource(t, src, 3, "three firing events")
			e.settle(t)
			if a := src.Alerts(); len(a) != 3 {
				t.Errorf("alerts %+v, want one per group", a)
			}
			if n := e.n(t, "SELECT count(*) FROM notify_digests WHERE org_id = $1", uuid.UUID(e.org)); n != 0 {
				t.Errorf("%d digests, want none", n)
			}
		})
	}
}
