//go:build itest

package gateway_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestManagedRule409 (#672 §5, ALR-103, T11-019): every write route of a managed rule answers 409
// conflict with hint reason managed and no current rule, and writes nothing; the rule read and the
// list carry managedBy, the read its folder.
func TestManagedRule409(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		h := e.gateway(t, nil, nil)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET managed_by = 'git:ops' WHERE id = $1", e.rID)
		before := e.state(t)
		etag := e.etag(t)
		spec := ruleSpec(t, "Renamed in the UI", "payments", rbacLink{board: e.b, panel: "p"}, rbacLink{board: e.d, panel: "q"})
		pin, err := json.Marshal(map[string]any{"board": e.b, "newPanel": true})
		if err != nil {
			t.Fatal(err)
		}
		for name, r := range map[string]rbacResp{
			"PUT":    call(t, h, "", http.MethodPut, rbacRules+"/"+e.r, wrap(spec), "If-Match", etag),
			"DELETE": call(t, h, "", http.MethodDelete, rbacRules+"/"+e.r, nil, "If-Match", etag),
			"pause":  call(t, h, "", http.MethodPost, rbacRules+"/"+e.r+"/pause", nil, "If-Match", etag),
			"resume": call(t, h, "", http.MethodPost, rbacRules+"/"+e.r+"/resume", nil, "If-Match", etag),
			"pin":    call(t, h, "", http.MethodPost, rbacRules+"/"+e.r+"/links", pin, "If-Match", etag),
			"detach": call(t, h, "", http.MethodDelete, e.linkPath(e.d, "q"), nil, "If-Match", etag),
			"resync": call(t, h, "", http.MethodPost, e.linkPath(e.b, "p")+"/resync", nil, "If-Match", etag),
		} {
			code, hint, _ := errOf(r)
			if r.status != http.StatusConflict || code != "conflict" || hint["reason"] != "managed" || r.body["current"] != nil {
				t.Errorf("%s: %d %s, want 409 conflict managed without current", name, r.status, r.raw)
			}
		}
		if after := e.state(t); after != before {
			t.Errorf("refused writes changed the database:\n%s\nwant\n%s", after, before)
		}
		r := call(t, h, "", http.MethodGet, rbacRules+"/"+e.r, nil)
		if r.status != http.StatusOK || r.body["managedBy"] != "git:ops" || r.body["folder"] != "root" {
			t.Errorf("GET: %d managedBy %v folder %v", r.status, r.body["managedBy"], r.body["folder"])
		}
		r = call(t, h, "", http.MethodGet, rbacRules, nil)
		items, _ := r.body["items"].([]any)
		var item map[string]any
		for _, it := range items {
			if m, _ := it.(map[string]any); m["uid"] == e.r {
				item = m
			}
		}
		if r.status != http.StatusOK || item == nil || item["managedBy"] != "git:ops" {
			t.Errorf("list: %d item %v", r.status, item)
		}
	})
}
