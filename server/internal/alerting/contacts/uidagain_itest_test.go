//go:build itest

package contacts_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:contact-uid-again: the uid of a deleted contact point can be used again. The new one goes on from its version and has nothing else
// of it: no secret, no role, and no message that still waits for the deleted one.
func TestContactUIDAgain(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			ok := func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }
			old, next := newReceiver(t, ok), newReceiver(t, ok)
			body := func(name, more string, to *receiver, settings map[string]any) string {
				settings["url"], settings["tls"] = value(to.urlOf(t, 41)), map[string]any{"caCertPem": to.pemOf()}
				b, err := json.Marshal([]any{map[string]any{"uid": "hook", "kind": "webhook", "settings": settings}})
				if err != nil {
					t.Fatal(err)
				}
				return `{"uid":"pager","name":"` + name + `"` + more + `,"integrations":` + string(b) + `}`
			}
			none := func() map[string]any { return map[string]any{} }
			id := func() uuid.UUID {
				return uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE uid = 'pager'"))
			}
			if r := e.do(t, http.MethodPost, cpRoute, body("Old", `,"isFallback":true`, old, map[string]any{"auth": map[string]any{"kind": "bearer", "token": value("token-0123456789")}})); r.status != http.StatusCreated {
				t.Fatalf("create: %d %s", r.status, r.raw)
			}
			first := id()
			waiting, _ := notifytest.Enqueue(t, e.db, e.org, first, notifytest.Job{Notification: notifytest.Fixture(1)})
			if r := e.do(t, http.MethodDelete, cpRoute+"/pager", "", "If-Match", `"1"`); r.status != http.StatusNoContent {
				t.Fatalf("delete: %d %s", r.status, r.raw)
			}

			// A create that keeps a secret has none to keep.
			keeps := map[string]any{"auth": map[string]any{"kind": "bearer", "token": map[string]any{"set": true}}}
			if r := e.do(t, http.MethodPost, cpRoute, body("New", "", next, keeps)); r.status != http.StatusUnprocessableEntity {
				t.Errorf("a create with a secret's read form: %d %s", r.status, r.raw)
			}
			r := e.do(t, http.MethodPost, cpRoute, body("New", "", next, none()))
			if r.status != http.StatusCreated || r.header.Get("ETag") != `"3"` || r.body["version"] != float64(3) || r.body["isFallback"] != false || r.body["name"] != "New" {
				t.Fatalf("the uid again: %d %s %s, want version 3", r.status, r.header.Get("ETag"), r.raw)
			}
			if strings.Contains(string(r.raw), "auth") {
				t.Errorf("the old settings are back: %s", r.raw)
			}
			second := id()
			if got := e.count(t, "SELECT count(*) FROM secrets WHERE owner_id = $1", first); second == first || got != 0 {
				t.Errorf("the deleted one has %d secrets; the same row: %v", got, second == first)
			}
			if got := e.count(t, "SELECT count(*) FROM secrets WHERE owner_id = $1", second); got != 1 {
				t.Errorf("the new one has %d secrets, want 1", got)
			}
			if r := e.do(t, http.MethodPost, cpRoute, body("New", "", next, none())); r.status != http.StatusConflict || !strings.Contains(string(r.raw), "uid_taken") {
				t.Errorf("once more: %d %s", r.status, r.raw)
			}
			// Whoever still has the deleted one open can't save over the new one.
			for _, tag := range []string{`"1"`, `"2"`} {
				if r := e.do(t, http.MethodPut, cpRoute+"/pager", body("Old", "", old, none()), "If-Match", tag); r.status != http.StatusConflict {
					t.Errorf("a save with the old ETag %s: %d %s", tag, r.status, r.raw)
				}
			}
			if got := strings.Join(e.audits(t), ","); !strings.HasSuffix(got, "contact_point.delete,secret.set,contact_point.uid.free,contact_point.create") {
				t.Errorf("audit %s", got)
			}

			e.worker(t)
			sent, _ := notifytest.Enqueue(t, e.db, e.org, second, notifytest.Job{Notification: notifytest.Fixture(2)})
			status := func(job uuid.UUID) string {
				return storetest.QueryString(t, e.tdb.SuperURL, "SELECT status || ' ' || coalesce(last_error, '') FROM delivery_jobs WHERE id = $1", job)
			}
			waitFor(t, 20*time.Second, "both messages end", func() bool {
				return !strings.HasPrefix(status(waiting), "pending") && !strings.HasPrefix(status(sent), "pending")
			})
			if a, b := status(waiting), status(sent); a != "failed contact point deleted" || !strings.HasPrefix(b, "delivered") {
				t.Errorf("the old message: %q, the new one: %q", a, b)
			}
			if o, n := old.count(), next.count(); o != 0 || n != 1 {
				t.Errorf("the old address got %d, the new one %d; want 0 and 1", o, n)
			}
		})
	}
}

// A contact point that the deployment made keeps its uid when it is deleted.
func TestContactUIDProvisioned(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			body := fallbackBody(core.DeploymentHeartbeatUID, "")
			if r := e.do(t, http.MethodPost, cpRoute, body); r.status != http.StatusCreated {
				t.Fatalf("create: %d %s", r.status, r.raw)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET managed_by = $1, deleted_at = now()", core.DeploymentHeartbeatOwner)
			if r := e.do(t, http.MethodPost, cpRoute, body); r.status != http.StatusConflict || !strings.Contains(string(r.raw), "uid_taken") {
				t.Errorf("create: %d %s, want 409 uid_taken", r.status, r.raw)
			}
		})
	}
}
