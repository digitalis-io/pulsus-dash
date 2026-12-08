//go:build itest

package contacts_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestContactHeartbeatFlag (#645 §3.5): one heartbeat point per organisation (409
// heartbeat_taken); a PUT without isHeartbeat keeps it; a heartbeat point cannot be the fallback
// (422 contact.isHeartbeat.fallback); an explicit false clears it; a non-boolean is a field error.
func TestContactHeartbeatFlag(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			r := e.do(t, http.MethodPost, cpRoute, fallbackBody("hb", `,"isHeartbeat":true`))
			if r.status != http.StatusCreated || r.body["isHeartbeat"] != true {
				t.Fatalf("create the heartbeat point: %d %s", r.status, r.raw)
			}
			if g := e.do(t, http.MethodGet, cpRoute+"/hb", ""); g.body["isHeartbeat"] != true {
				t.Errorf("GET hb: %s, want isHeartbeat true", g.raw)
			}
			list := e.do(t, http.MethodGet, cpRoute, "")
			items, _ := list.body["items"].([]any)
			if len(items) != 1 || items[0].(map[string]any)["isHeartbeat"] != true {
				t.Errorf("list: %s, want hb with isHeartbeat true", list.raw)
			}
			r = e.do(t, http.MethodPost, cpRoute, fallbackBody("other", `,"isHeartbeat":true`))
			if code, reason := errorOf(r); r.status != http.StatusConflict || code != "conflict" || reason != "heartbeat_taken" {
				t.Errorf("a second heartbeat point: %d %s, want 409 heartbeat_taken", r.status, r.raw)
			}
			if n := e.count(t, "SELECT count(*) FROM contact_points WHERE uid = 'other'"); n != 0 {
				t.Errorf("the refused create wrote %d rows", n)
			}
			// A legacy PUT: no isHeartbeat member, a new name.
			p := e.do(t, http.MethodPut, cpRoute+"/hb", strings.Replace(fallbackBody("hb", ""), "Fallback hb", "Renamed", 1), "If-Match", `"1"`)
			if p.status != http.StatusOK || saved(p)["isHeartbeat"] != true {
				t.Errorf("legacy PUT: %d %s, want the flag kept", p.status, p.raw)
			}
			if f := storetest.QueryString(t, e.tdb.SuperURL, "SELECT is_heartbeat::text FROM contact_points WHERE uid = 'hb'"); f != "true" {
				t.Errorf("is_heartbeat after a legacy PUT = %s, want true", f)
			}
			p = e.do(t, http.MethodPut, cpRoute+"/hb", fallbackBody("hb", `,"isFallback":true`), "If-Match", `"2"`)
			if p.status != http.StatusUnprocessableEntity || !contains(fields(p), "/isHeartbeat contact.isHeartbeat.fallback") {
				t.Errorf("isFallback on the heartbeat point: %d %s, want 422 contact.isHeartbeat.fallback", p.status, p.raw)
			}
			r = e.do(t, http.MethodPost, cpRoute, fallbackBody("both", `,"isHeartbeat":true,"isFallback":true`))
			if r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/isHeartbeat contact.isHeartbeat.fallback") {
				t.Errorf("a create both heartbeat and fallback: %d %s, want 422 contact.isHeartbeat.fallback", r.status, r.raw)
			}
			p = e.do(t, http.MethodPut, cpRoute+"/hb", fallbackBody("hb", `,"isHeartbeat":false`), "If-Match", `"2"`)
			if p.status != http.StatusOK || saved(p)["isHeartbeat"] != false {
				t.Errorf("explicit false: %d %s, want the flag cleared", p.status, p.raw)
			}
			diff := storetest.QueryString(t, e.tdb.SuperURL, `SELECT diff::text FROM audit_events WHERE action = 'contact_point.update'
				AND resource_id = 'hb' ORDER BY at DESC, id LIMIT 1`)
			if !strings.Contains(diff, "isHeartbeat") {
				t.Errorf("clearing audit diff %s, want the isHeartbeat change", diff)
			}
			r = e.do(t, http.MethodPost, cpRoute, fallbackBody("bad", `,"isHeartbeat":"yes"`))
			if r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/isHeartbeat contact.isHeartbeat.invalid") {
				t.Errorf("a non-boolean isHeartbeat: %d %s, want contact.isHeartbeat.invalid", r.status, r.raw)
			}
			if r := e.do(t, http.MethodPost, cpRoute, fallbackBody("other", `,"isHeartbeat":true`)); r.status != http.StatusCreated {
				t.Errorf("a heartbeat point once the flag is cleared: %d %s", r.status, r.raw)
			}
		})
	}
}
