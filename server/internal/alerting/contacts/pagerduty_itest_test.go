//go:build itest

package contacts_test

import (
	"encoding/json"
	"net/http"
	"net/netip"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestPagerDutyContactPoint (ALR-060, ALR-061, ALR-062, #754): a pagerduty integration saved
// through the API seals the routing key (stored as a ref, read as a status), records the region's
// host for the rate limits, refuses a malformed key at its pointer, and its test send triggers a
// [TEST] event at info severity on the Events v2 stub; a key the service refuses (400) fails
// http_status 400. The routing keys are in no row, log or response.
func TestPagerDutyContactPoint(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true, Exceptions: map[core.OrgID][]netip.Prefix{e.org: {netip.MustParsePrefix("127.0.0.0/8")}}},
				egress.Options{})
			e.workerWith(t, e.db, 4, nil, eg)
			stub := notifytest.PagerDutyEvents()
			svc := stub.NewRoute(t, nil)
			refused := stub.NewRoute(t, func(int) (int, string) { return http.StatusBadRequest, "" })
			integ := func(key any, extra map[string]any) []map[string]any {
				s := map[string]any{"routingKey": key}
				for k, v := range extra {
					s[k] = v
				}
				return []map[string]any{{"uid": "pd", "kind": "pagerduty", "settings": s}}
			}
			r := e.create(t, cp{UID: "oncall", Name: "On-call", Delivery: map[string]any{"timeoutSeconds": 5},
				Integrations: integ(value(svc.Key), map[string]any{"region": "eu", "severity": "auto",
					"customDetails": []map[string]any{{"key": "team", "value": "sre"}}})})
			slotsOnlyRefs(t, e.stored(t, "oncall"), "/routingKey")
			var got struct {
				Integrations []struct {
					Kind     string         `json:"kind"`
					Settings map[string]any `json:"settings"`
				} `json:"integrations"`
			}
			if err := json.Unmarshal(r.raw, &got); err != nil || len(got.Integrations) != 1 || got.Integrations[0].Kind != "pagerduty" ||
				got.Integrations[0].Settings["region"] != "eu" {
				t.Fatalf("created %s (%v)", r.raw, err)
			}
			if st, _ := got.Integrations[0].Settings["routingKey"].(map[string]any); st["set"] != true {
				t.Errorf("routingKey read as %v, want a set status", got.Integrations[0].Settings["routingKey"])
			}
			host := storetest.QueryString(t, e.tdb.SuperURL, `SELECT coalesce(string_agg(h.integration_uid || '=' || h.host, ','), '')
				FROM contact_points c JOIN notify_integration_hosts h ON h.org_id = c.org_id AND h.contact_point_id = c.id WHERE c.uid = 'oncall'`)
			if host != "pd=127.0.0.1" {
				t.Errorf("host %q, want pd=127.0.0.1 (the region's endpoint)", host)
			}
			bad := e.do(t, http.MethodPost, cpRoute, cp{UID: "bad", Name: "Bad", Integrations: integ(value("not-a-key"), nil)}.json(t))
			if bad.status != http.StatusUnprocessableEntity || !strings.Contains(string(bad.raw), "/integrations/0/settings/routingKey") ||
				!strings.Contains(string(bad.raw), "contact.routingKey.invalid") {
				t.Errorf("bad key: %d %s", bad.status, bad.raw)
			}

			if r := e.test(t, "oncall", "pd"); r.body["outcome"] != "success" || r.body["kind"] != "pagerduty" || num(r.body["status"]) != 202 {
				t.Errorf("test send: %s", r.raw)
			}
			evs := svc.Events()
			if len(evs) != 1 || evs[0].Action != "trigger" {
				t.Fatalf("%d events, want one trigger", len(evs))
			}
			var ev struct {
				Payload struct {
					Summary       string         `json:"summary"`
					Severity      string         `json:"severity"`
					CustomDetails map[string]any `json:"custom_details"`
				} `json:"payload"`
			}
			if err := json.Unmarshal(evs[0].Raw, &ev); err != nil || !strings.HasPrefix(ev.Payload.Summary, "[TEST] ") || ev.Payload.Severity != "info" ||
				ev.Payload.CustomDetails["team"] != "sre" {
				t.Errorf("test event %s (%v), want a [TEST] summary at info with the custom detail", evs[0].Raw, err)
			}

			e.create(t, cp{UID: "refused", Name: "Refused", Delivery: map[string]any{"timeoutSeconds": 5}, Integrations: integ(value(refused.Key), nil)})
			if r := e.test(t, "refused", "pd"); r.body["outcome"] != "failed" || num(r.body["status"]) != 400 || r.body["class"] != "http_status" {
				t.Errorf("refused test send: %s", r.raw)
			}
			for _, k := range []string{svc.Key, refused.Key} {
				secretstest.AssertAbsent(t, []byte(k), e.dump(t)...)
			}
		})
	}
}

// TestPagerDutyRefusals (#754 code review r1 #2 and #3): a contact point with a pagerduty
// integration refuses sendResolved false (its incidents would never resolve) with
// contact.delivery.sendResolved.pagerduty at /delivery/sendResolved, on create and on save, and
// refuses to be the heartbeat contact point (a firing Watchdog about once a minute keeps one
// incident open) with contact.isHeartbeat.pagerduty at /isHeartbeat, whether the flag or the
// integration comes second.
func TestPagerDutyRefusals(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			key := notifytest.PagerDutyEvents().NewRoute(t, nil).Key
			pd := map[string]any{"uid": "pd", "kind": "pagerduty", "settings": map[string]any{"routingKey": value(key)}}
			hook := map[string]any{"uid": "hook", "kind": "webhook", "settings": map[string]any{"url": value("https://hooks.example.test/x")}}
			refused := func(what string, r resp, pointer, key string) {
				t.Helper()
				if r.status != http.StatusUnprocessableEntity || !strings.Contains(string(r.raw), `"pointer":"`+pointer+`"`) ||
					!strings.Contains(string(r.raw), key) {
					t.Errorf("%s: %d %s, want 422 %s at %s", what, r.status, r.raw, key, pointer)
				}
			}
			body := cp{UID: "quiet", Name: "Quiet", Delivery: map[string]any{"sendResolved": false}, Integrations: []map[string]any{pd}}
			refused("create with sendResolved false", e.do(t, http.MethodPost, cpRoute, body.json(t)), "/delivery/sendResolved",
				"contact.delivery.sendResolved.pagerduty")
			e.create(t, cp{UID: "loud", Name: "Loud", Integrations: []map[string]any{pd}})
			body = cp{UID: "loud", Name: "Loud", Delivery: map[string]any{"sendResolved": false}, Integrations: []map[string]any{pd}}
			refused("save with sendResolved false", e.do(t, http.MethodPut, cpRoute+"/loud", body.json(t), "If-Match", `"1"`), "/delivery/sendResolved",
				"contact.delivery.sendResolved.pagerduty")

			raw := func(m map[string]any) string {
				b, err := json.Marshal(m)
				if err != nil {
					t.Fatal(err)
				}
				return string(b)
			}
			e.create(t, cp{UID: "pdonly", Name: "PD only", Integrations: []map[string]any{pd}})
			refused("make a pagerduty contact point the heartbeat", e.do(t, http.MethodPut, cpRoute+"/pdonly",
				raw(map[string]any{"uid": "pdonly", "name": "PD only", "isHeartbeat": true, "integrations": []map[string]any{pd}}), "If-Match", `"1"`),
				"/isHeartbeat", "contact.isHeartbeat.pagerduty")
			refused("create a pagerduty heartbeat", e.do(t, http.MethodPost, cpRoute,
				raw(map[string]any{"uid": "beat", "name": "Beat", "isHeartbeat": true, "integrations": []map[string]any{pd}})),
				"/isHeartbeat", "contact.isHeartbeat.pagerduty")
			if r := e.do(t, http.MethodPost, cpRoute, raw(map[string]any{"uid": "beat", "name": "Beat", "isHeartbeat": true,
				"integrations": []map[string]any{hook}})); r.status != http.StatusCreated {
				t.Fatalf("create the heartbeat: %d %s", r.status, r.raw)
			}
			refused("add pagerduty to the heartbeat", e.do(t, http.MethodPut, cpRoute+"/beat",
				raw(map[string]any{"uid": "beat", "name": "Beat", "integrations": []map[string]any{hook, pd}}), "If-Match", `"1"`),
				"/isHeartbeat", "contact.isHeartbeat.pagerduty")
		})
	}
}
