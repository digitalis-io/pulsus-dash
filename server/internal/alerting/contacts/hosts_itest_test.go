//go:build itest

package contacts_test

import (
	"net/http"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestIntegrationHosts (#633 §4.6): a save records each integration's destination host at the
// contact point's new version: created with its URL, moved with a changed URL, kept current by a
// save that keeps the URL, and removed with the integration. The read view carries limitsState
// and the rate limit.
func TestIntegrationHosts(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			row := func() string {
				return storetest.QueryString(t, e.tdb.SuperURL, `SELECT coalesce(string_agg(h.integration_uid || '=' || h.host || '@' || (h.cp_version = c.version)::text, ','), '')
					FROM contact_points c LEFT JOIN notify_integration_hosts h ON h.org_id = c.org_id AND h.contact_point_id = c.id WHERE c.uid = 'pager'`)
			}
			body := newCP("pager", 10, map[string]any{"url": value("https://Hooks.Example.NET:8443/x")})
			body.Delivery["rateLimit"] = map[string]any{"count": 30, "intervalSeconds": 60}
			r := e.create(t, body)
			if got := row(); got != "a1=hooks.example.net@true" {
				t.Errorf("after create: %q, want a1=hooks.example.net at the current version", got)
			}
			if r.body["limitsState"] != "pending_upgrade" {
				t.Errorf("limitsState %v, want pending_upgrade", r.body["limitsState"])
			}
			if d, _ := r.body["delivery"].(map[string]any); d["rateLimit"] == nil {
				t.Errorf("delivery %v, want the rate limit", r.body["delivery"])
			}
			changed := newCP("pager", 10, map[string]any{"url": value("https://other.example.net/y")})
			if p := e.do(t, http.MethodPut, cpRoute+"/pager", changed.json(t), "If-Match", `"1"`); p.status != http.StatusOK {
				t.Fatalf("save: %d %s", p.status, p.raw)
			}
			if got := row(); got != "a1=other.example.net@true" {
				t.Errorf("after the URL change: %q", got)
			}
			renamed := newCP("pager", 10, map[string]any{"url": map[string]any{"keep": true}})
			renamed.Name = "Renamed"
			if p := e.do(t, http.MethodPut, cpRoute+"/pager", renamed.json(t), "If-Match", `"2"`); p.status != http.StatusOK {
				t.Fatalf("rename: %d %s", p.status, p.raw)
			}
			if got := row(); got != "a1=other.example.net@true" {
				t.Errorf("after a save keeping the URL: %q", got)
			}
			removed := cp{UID: "pager", Name: "Renamed", Integrations: []map[string]any{}}
			if p := e.do(t, http.MethodPut, cpRoute+"/pager", removed.json(t), "If-Match", `"3"`); p.status != http.StatusOK {
				t.Fatalf("remove: %d %s", p.status, p.raw)
			}
			if got := row(); got != "" {
				t.Errorf("after removing the integration: %q, want no row", got)
			}
		})
	}
}
