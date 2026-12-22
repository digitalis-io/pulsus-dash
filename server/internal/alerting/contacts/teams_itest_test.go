//go:build itest

package contacts_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestTeamsContactPoint (itest:teams-contact-point, ALR-060 to ALR-062, #755): a teams integration
// saved through the API seals its URL without last4 (stored as a ref, read as {set, rotated_at}),
// keeps it across a save that echoes the read form, records only the host, and refuses a bad URL at
// its pointer. Its test send posts a [TEST] card; a URL the receiver refuses fails http_status 401.
// Neither the URL nor its last four characters are in a row, audit event, log or response.
func TestTeamsContactPoint(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true, Exceptions: map[core.OrgID][]netip.Prefix{e.org: {netip.MustParsePrefix("127.0.0.0/8")}}},
				egress.Options{})
			e.workerWith(t, e.db, 4, nil, eg)
			var mu sync.Mutex
			var bodies [][]byte
			flow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				mu.Lock()
				bodies = append(bodies, b)
				mu.Unlock()
				if strings.HasPrefix(r.URL.Path, "/revoked/") {
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				w.WriteHeader(http.StatusAccepted)
			}))
			t.Cleanup(flow.Close)
			const sig = "SENTINELsignature~!Zq"
			integ := func(u any) []map[string]any {
				return []map[string]any{{"uid": "a1", "kind": "teams", "settings": map[string]any{"url": u}}}
			}
			okURL, revoked := flow.URL+"/ok/invoke?sig="+sig, flow.URL+"/revoked/invoke?sig="+sig
			r := e.create(t, cp{UID: "team", Name: "Team", Delivery: map[string]any{"timeoutSeconds": 5}, Integrations: integ(value(okURL))})
			slotsOnlyRefs(t, e.stored(t, "team"), "/url")
			var got struct {
				Integrations []struct {
					Kind     string                    `json:"kind"`
					Settings map[string]map[string]any `json:"settings"`
				} `json:"integrations"`
			}
			if err := json.Unmarshal(r.raw, &got); err != nil || len(got.Integrations) != 1 || got.Integrations[0].Kind != "teams" {
				t.Fatalf("created %s (%v)", r.raw, err)
			}
			st := got.Integrations[0].Settings["url"]
			if st["set"] != true || st["last4"] != nil || st["rotated_at"] == nil || len(st) != 2 {
				t.Errorf("url read as %v, want set and rotated_at only", st)
			}
			if n := e.count(t, "SELECT count(*) FROM secrets WHERE field = 'a1.url' AND last4 IS NULL"); n != 1 {
				t.Errorf("%d sealed urls without last4, want 1", n)
			}
			host := storetest.QueryString(t, e.tdb.SuperURL, `SELECT coalesce(string_agg(h.integration_uid || '=' || h.host, ','), '')
				FROM contact_points c JOIN notify_integration_hosts h ON h.org_id = c.org_id AND h.contact_point_id = c.id WHERE c.uid = 'team'`)
			if host != "a1=127.0.0.1" {
				t.Errorf("host %q, want a1=127.0.0.1", host)
			}
			bad := e.do(t, http.MethodPost, cpRoute, cp{UID: "bad", Name: "Bad", Integrations: integ(value("flows.example.test/x"))}.json(t))
			if bad.status != http.StatusUnprocessableEntity || !strings.Contains(string(bad.raw), "/integrations/0/settings/url") ||
				!strings.Contains(string(bad.raw), "contact.url.invalid") {
				t.Errorf("bad url: %d %s", bad.status, bad.raw)
			}
			kept := e.do(t, http.MethodPut, cpRoute+"/team", cp{UID: "team", Name: "Team renamed", Delivery: map[string]any{"timeoutSeconds": 5},
				Integrations: integ(st)}.json(t), "If-Match", `"1"`)
			if kept.status != http.StatusOK {
				t.Fatalf("save with the read form: %d %s", kept.status, kept.raw)
			}

			if r := e.test(t, "team", "a1"); r.body["outcome"] != "success" || r.body["kind"] != "teams" || num(r.body["status"]) != 202 {
				t.Errorf("test send: %s", r.raw)
			}
			mu.Lock()
			if len(bodies) != 1 || !strings.Contains(string(bodies[0]), `"text":"[TEST] `) || !strings.Contains(string(bodies[0]), `"type":"AdaptiveCard"`) {
				t.Errorf("%d cards, want one with the [TEST] title: %s", len(bodies), bodies)
			}
			mu.Unlock()
			e.create(t, cp{UID: "revoked", Name: "Revoked", Delivery: map[string]any{"timeoutSeconds": 5}, Integrations: integ(value(revoked))})
			if r := e.test(t, "revoked", "a1"); r.body["outcome"] != "failed" || num(r.body["status"]) != 401 || r.body["class"] != "http_status" {
				t.Errorf("revoked test send: %s", r.raw)
			}
			for _, s := range []string{okURL, revoked, sig, sig[len(sig)-4:]} {
				secretstest.AssertAbsent(t, []byte(s), e.dump(t)...)
			}
		})
	}
}
