//go:build itest

package contacts_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestIncidentioContactPoint (itest:incidentio-contact-point, ALR-060, ALR-061, ALR-062, #756): an
// incidentio integration saved through the API seals the token (stored as a ref, read as a status)
// and keeps the URL readable; the token is kept with the same URL and must be typed again with
// another; a test send is a [TEST] event at info; a wrong token fails http_status 401 and an
// allowlist without the host egress_host; sendResolved false and the heartbeat role are refused.
func TestIncidentioContactPoint(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.setActivation(t, "active", -1)
			stub := notifytest.IncidentSources()
			one, two := stub.NewSource(t, nil), stub.NewSource(t, nil)
			integ := func(s *notifytest.IncidentSource, token any) []map[string]any {
				settings := map[string]any{"url": s.SettingsURL()}
				if token != nil {
					settings["token"] = token
				}
				return []map[string]any{{"uid": "io", "kind": "incidentio", "settings": settings}}
			}
			raw := func(m map[string]any) string {
				b, err := json.Marshal(m)
				if err != nil {
					t.Fatal(err)
				}
				return string(b)
			}
			refused := func(what string, r resp, field string) {
				t.Helper()
				if r.status != http.StatusUnprocessableEntity || !contains(fields(r), field) {
					t.Errorf("%s: %d %s, want 422 %s", what, r.status, r.raw, field)
				}
			}
			w := e.workerWith(t, e.db, 4, nil, e.loopbackPolicy(true), nil)
			point := cp{UID: "oncall", Name: "On-call", Delivery: map[string]any{"timeoutSeconds": 5}, Integrations: integ(one, value(one.Token))}
			r := e.create(t, point)
			slotsOnlyRefs(t, e.stored(t, "oncall"), "/token")
			var got struct {
				Integrations []struct {
					Settings struct {
						URL   string         `json:"url"`
						Token map[string]any `json:"token"`
					} `json:"settings"`
				} `json:"integrations"`
			}
			if err := json.Unmarshal(r.raw, &got); err != nil || len(got.Integrations) != 1 || got.Integrations[0].Settings.URL != one.SettingsURL() ||
				got.Integrations[0].Settings.Token["set"] != true || got.Integrations[0].Settings.Token["last4"] != one.Token[len(one.Token)-4:] {
				t.Errorf("created %s (%v), want the URL and the token's status", r.raw, err)
			}
			bad := point
			bad.UID, bad.Integrations = "bad", integ(one, value("Bearer x"))
			refused("a token with Bearer", e.do(t, http.MethodPost, cpRoute, bad.json(t)), "/integrations/0/settings/token contact.token.invalid")

			test := func(uid string) resp { return e.test(t, uid, "io") }
			if r := test("oncall"); r.body["outcome"] != "success" || r.body["kind"] != "incidentio" || num(r.body["status"]) != 202 {
				t.Errorf("test send: %s", r.raw)
			}
			evs := one.Events()
			var ev struct {
				Title    string `json:"title"`
				Metadata struct {
					Severity string `json:"severity"`
				} `json:"metadata"`
			}
			if len(evs) != 1 || evs[0].Action != "firing" || json.Unmarshal(evs[0].Raw, &ev) != nil || !strings.HasPrefix(ev.Title, "[TEST] ") ||
				ev.Metadata.Severity != "info" {
				t.Errorf("test events %+v, want one firing [TEST] event at info", evs)
			}

			// The token belongs to its source.
			save := func(version string, i []map[string]any) resp {
				p := point
				p.Integrations = i
				return e.do(t, http.MethodPut, cpRoute+"/oncall", p.json(t), "If-Match", `"`+version+`"`)
			}
			point.Name = "On-call 2"
			if r := save("1", integ(one, nil)); r.status != http.StatusOK {
				t.Errorf("the same URL without the token: %d %s, want it kept", r.status, r.raw)
			}
			if r := test("oncall"); r.body["outcome"] != "success" {
				t.Errorf("test with the kept token: %s", r.raw)
			}
			refused("another URL without the token", save("2", integ(two, nil)), "/integrations/0/settings/token contact.secret.rebind_required")
			if r := save("2", integ(two, value(two.Token))); r.status != http.StatusOK {
				t.Errorf("another URL with its token: %d %s", r.status, r.raw)
			}
			if r := test("oncall"); r.body["outcome"] != "success" || len(two.Events()) != 1 {
				t.Errorf("test at the second source: %s, %d events", r.raw, len(two.Events()))
			}

			const wrong = "not-the-token-0123456789"
			e.create(t, cp{UID: "wrong", Name: "Wrong", Delivery: map[string]any{"timeoutSeconds": 5}, Integrations: integ(one, value(wrong))})
			if r := test("wrong"); r.body["outcome"] != "failed" || num(r.body["status"]) != 401 || r.body["class"] != "http_status" {
				t.Errorf("test with a wrong token: %s", r.raw)
			}
			w.stop()
			w = e.refusing(t, egress.Policy{Mode: egress.ModeAllowlist, AllowHTTP: true, AllowHosts: []string{"other.example.test"}})
			if r := test("oncall"); r.body["outcome"] != "failed" || r.body["class"] != "internal" || r.body["reason"] != "egress_host" {
				t.Errorf("test with an allowlist without the host: %s, want egress_host", r.raw)
			}
			w.stop()

			// It must always send resolves, and cannot be the heartbeat: on create, on save and by a move.
			loud := point
			loud.Integrations, loud.Delivery = integ(two, nil), map[string]any{"sendResolved": false}
			refused("save with sendResolved false", e.do(t, http.MethodPut, cpRoute+"/oncall", loud.json(t), "If-Match", `"3"`),
				"/delivery/sendResolved contact.delivery.sendResolved.incidentio")
			loud.UID, loud.Integrations = "quiet", integ(two, value(two.Token))
			refused("create with sendResolved false", e.do(t, http.MethodPost, cpRoute, loud.json(t)), "/delivery/sendResolved contact.delivery.sendResolved.incidentio")
			const beat = "/isHeartbeat contact.isHeartbeat.incidentio"
			refused("create a heartbeat", e.do(t, http.MethodPost, cpRoute, raw(map[string]any{"uid": "beat", "name": "Beat", "isHeartbeat": true,
				"integrations": integ(two, value(two.Token))})), beat)
			refused("make it the heartbeat", e.do(t, http.MethodPut, cpRoute+"/oncall", raw(map[string]any{"uid": "oncall", "name": "On-call", "isHeartbeat": true,
				"integrations": integ(two, nil)}), "If-Match", `"3"`), beat)
			if r := e.do(t, http.MethodPost, cpRoute, raw(map[string]any{"uid": "beat", "name": "Beat", "isHeartbeat": true, "integrations": []map[string]any{
				{"uid": "hook", "kind": "webhook", "settings": map[string]any{"url": value("https://hooks.example.test/x")}}}})); r.status != http.StatusCreated {
				t.Fatalf("create the heartbeat: %d %s", r.status, r.raw)
			}
			refused("move the heartbeat to it", e.moveRole(t, "oncall", "heartbeat", "beat"), beat)
			for _, k := range []string{one.Token, two.Token, wrong} {
				secretstest.AssertAbsent(t, []byte(k), e.dump(t)...)
			}
		})
	}
}
