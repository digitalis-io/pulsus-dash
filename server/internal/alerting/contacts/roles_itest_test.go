//go:build itest

package contacts_test

import (
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// moveRole moves role to uid from the contact point from.
func (e *env) moveRole(t *testing.T, uid, role, from string) resp {
	t.Helper()
	return e.do(t, http.MethodPost, cpRoute+"/"+uid+"/roles/"+role, `{"from":"`+from+`"}`)
}

// holderOf is the holder a holder_changed refusal names, "" for none.
func holderOf(r resp) string {
	m, _ := r.body["error"].(map[string]any)
	h, _ := m["hint"].(map[string]any)
	x, _ := h["holder"].(map[string]any)
	uid, _ := x["uid"].(string)
	name, _ := x["name"].(string)
	return strings.TrimSpace(uid + " " + name)
}

// TestMoveRole (#764 §3.3): each role moves from the holder shown to another contact point in one
// step: one holder, both versions + 1, two audit rows and the host rows at the new versions. A
// repeat changes nothing, and every refusal writes nothing.
func TestMoveRole(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			state := func() string {
				return storetest.QueryString(t, e.tdb.SuperURL, `SELECT string_agg(concat_ws(' ', c.uid, c.version, CASE WHEN is_default THEN 'D' END,
					CASE WHEN is_fallback THEN 'F' END, CASE WHEN is_heartbeat THEN 'H' END, (h.cp_version = c.version)::text), ', ' ORDER BY c.uid)
					FROM contact_points c LEFT JOIN notify_integration_hosts h ON h.org_id = c.org_id AND h.contact_point_id = c.id WHERE c.deleted_at IS NULL`)
			}
			audits := func() int64 {
				return e.count(t, "SELECT count(*) FROM audit_events WHERE action = 'contact_point.update'")
			}
			for _, b := range []string{fallbackBody("a", `,"isDefault":true,"isFallback":true`), fallbackBody("b", ""), fallbackBody("h", `,"isHeartbeat":true`)} {
				if r := e.do(t, http.MethodPost, cpRoute, b); r.status != http.StatusCreated {
					t.Fatalf("create: %d %s", r.status, r.raw)
				}
			}
			want := func(what, s string, n int64) {
				t.Helper()
				if got := state(); got != s {
					t.Errorf("%s: %q, want %q", what, got, s)
				}
				if got := audits(); got != n {
					t.Errorf("%s: %d audit rows, want %d", what, got, n)
				}
			}
			want("created", "a 1 D F true, b 1 true, h 1 H true", 0)

			r := e.moveRole(t, "b", "default", "a")
			if r.status != http.StatusOK || r.body["changed"] != true || saved(r)["isDefault"] != true || saved(r)["etag"] != "2" {
				t.Errorf("move the default: %d %s", r.status, r.raw)
			}
			want("the default", "a 2 F true, b 2 D true, h 1 H true", 2)
			r = e.moveRole(t, "b", "default", "a")
			if r.status != http.StatusOK || r.body["changed"] != false || saved(r)["etag"] != "2" {
				t.Errorf("again: %d %s, want changed false", r.status, r.raw)
			}
			want("again", "a 2 F true, b 2 D true, h 1 H true", 2)
			if r = e.moveRole(t, "b", "fallback", "a"); r.status != http.StatusOK {
				t.Errorf("move the fallback: %d %s", r.status, r.raw)
			}
			if r = e.moveRole(t, "a", "heartbeat", "h"); r.status != http.StatusOK {
				t.Errorf("move the heartbeat: %d %s", r.status, r.raw)
			}
			now, n := "a 4 H true, b 3 D F true, h 2 true", int64(6)
			want("all three", now, n)
			diff := storetest.QueryString(t, e.tdb.SuperURL, `SELECT diff::text FROM audit_events WHERE action = 'contact_point.update'
				AND resource_id = 'h' ORDER BY at DESC, id LIMIT 1`)
			if !strings.Contains(diff, "isHeartbeat") || strings.Contains(diff, "hook.example") {
				t.Errorf("audit diff %s, want the isHeartbeat change alone", diff)
			}

			// Refusals.
			if r = e.moveRole(t, "h", "default", "a"); r.status != http.StatusConflict || holderOf(r) != "b Fallback b" {
				t.Errorf("a stale holder: %d %s, want 409 holder_changed naming b", r.status, r.raw)
			} else if _, reason := errorOf(r); reason != "holder_changed" {
				t.Errorf("a stale holder: reason %q", reason)
			}
			for _, uid := range []string{"nope", "Not-A-Uid!"} {
				if r = e.moveRole(t, uid, "default", "b"); r.status != http.StatusNotFound {
					t.Errorf("target %s: %d %s, want 404", uid, r.status, r.raw)
				}
			}
			if r = e.moveRole(t, "h", "owner", "b"); r.status != http.StatusNotFound {
				t.Errorf("an unknown role: %d %s, want 404", r.status, r.raw)
			}
			for _, body := range []string{`{}`, `{"from":""}`, `{"from":"b","to":"h"}`, `[]`} {
				if r = e.do(t, http.MethodPost, cpRoute+"/h/roles/default", body); r.status != http.StatusBadRequest {
					t.Errorf("body %s: %d %s, want 400", body, r.status, r.raw)
				}
			}
			// The heartbeat point cannot be the fallback, and the fallback not the heartbeat point.
			for _, m := range [][3]string{{"a", "fallback", "b"}, {"b", "heartbeat", "a"}} {
				if r = e.moveRole(t, m[0], m[1], m[2]); r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/isHeartbeat contact.isHeartbeat.fallback") {
					t.Errorf("%s to %s: %d %s, want 422 contact.isHeartbeat.fallback", m[1], m[0], r.status, r.raw)
				}
			}
			want("refused", now, n)
			pd := cp{UID: "pd", Name: "PagerDuty", Integrations: []map[string]any{{"uid": "pd", "kind": "pagerduty",
				"settings": map[string]any{"routingKey": value("0123456789abcdef0123456789abcdef"), "region": "us"}}}}
			e.create(t, pd)
			if r = e.moveRole(t, "pd", "heartbeat", "a"); r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/isHeartbeat contact.isHeartbeat.pagerduty") {
				t.Errorf("the heartbeat to PagerDuty: %d %s, want 422 contact.isHeartbeat.pagerduty", r.status, r.raw)
			}
			// Nobody holds it any more.
			if d := e.do(t, http.MethodPut, cpRoute+"/a", strings.Replace(fallbackBody("a", `,"isHeartbeat":false`), `{"value":"https://hook.example.test/a"}`, `{"keep":true}`, 1), "If-Match", `"4"`); d.status != http.StatusOK {
				t.Fatalf("clear the heartbeat: %d %s", d.status, d.raw)
			}
			if r = e.moveRole(t, "h", "heartbeat", "a"); r.status != http.StatusConflict || holderOf(r) != "" || !strings.Contains(string(r.raw), `"holder":null`) {
				t.Errorf("no holder: %d %s, want 409 holder_changed with a null holder", r.status, r.raw)
			}
			// A deployment's point neither gives nor takes a role.
			if state, reason, err := e.provision(t, e.takeLease(t), &contacts.HeartbeatSpec{URL: "https://hb.example.test/x"}); err != nil || state != core.DeploymentProvisioned {
				t.Fatalf("provision: %v %s %v", state, reason, err)
			}
			for _, m := range [][3]string{{"h", "heartbeat", core.DeploymentHeartbeatUID}, {core.DeploymentHeartbeatUID, "default", "b"}} {
				r = e.moveRole(t, m[0], m[1], m[2])
				if _, reason := errorOf(r); r.status != http.StatusConflict || reason != "contact_point_managed" {
					t.Errorf("%s from %s to %s: %d %s, want 409 contact_point_managed", m[1], m[2], m[0], r.status, r.raw)
				}
			}
			if got := audits(); got != n+1 {
				t.Errorf("the refusals wrote %d audit rows", got-n-1)
			}
		})
	}
}

// TestMoveRoleNeverVacant (#764 §3.3): while the default moves back and forth, others save both
// contact points and the leader provisions the heartbeat's, every read sees exactly one default,
// and nothing deadlocks.
func TestMoveRoleNeverVacant(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			for _, b := range []string{fallbackBody("a", `,"isDefault":true`), fallbackBody("b", "")} {
				if r := e.do(t, http.MethodPost, cpRoute, b); r.status != http.StatusCreated {
					t.Fatalf("create: %d %s", r.status, r.raw)
				}
			}
			fence := e.takeLease(t)
			var done atomic.Bool
			var wg sync.WaitGroup
			loop := func(f func(i int)) {
				wg.Go(func() {
					for i := 0; !done.Load(); i++ {
						f(i)
					}
				})
			}
			loop(func(int) {
				r := e.do(t, http.MethodGet, cpRoute, "")
				items, _ := r.body["items"].([]any)
				n := 0
				for _, x := range items {
					if m, _ := x.(map[string]any); m["isDefault"] == true {
						n++
					}
				}
				if n != 1 {
					t.Errorf("a list with %d defaults: %s", n, r.raw)
				}
			})
			for _, uid := range []string{"a", "b"} {
				loop(func(i int) {
					g := e.do(t, http.MethodGet, cpRoute+"/"+uid, "")
					body := fmt.Sprintf(`{"uid":%q,"name":"%s %d","isDefault":%v,"integrations":[{"uid":"a1","kind":"webhook","settings":{"url":{"keep":true}}}]}`,
						uid, uid, i, g.body["isDefault"])
					r := e.do(t, http.MethodPut, cpRoute+"/"+uid, body, "If-Match", fmt.Sprintf("%q", g.body["etag"]))
					if r.status != http.StatusOK && r.status != http.StatusConflict {
						t.Errorf("save %s: %d %s", uid, r.status, r.raw)
					}
				})
			}
			loop(func(i int) {
				spec := &contacts.HeartbeatSpec{URL: fmt.Sprintf("https://hb.example.test/%d", i)}
				if _, reason, err := e.provision(t, fence, spec); err != nil {
					t.Errorf("provision: %s %v", reason, err)
				}
			})
			from, to := "a", "b"
			for i := range 50 {
				if r := e.moveRole(t, to, "default", from); r.status != http.StatusOK || r.body["changed"] != true {
					t.Errorf("move %d to %s: %d %s", i, to, r.status, r.raw)
					break
				}
				from, to = to, from
			}
			done.Store(true)
			wg.Wait()
		})
	}
}
