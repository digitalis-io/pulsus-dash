//go:build itest

package contacts_test

import (
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestContactPointHealthReason (#615): GET answers the health over the last hour with the
// refusal reason of the newest finished row, and that GET body is still a valid PUT body that
// changes nothing.
func TestContactPointHealthReason(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, newCP("pager", 10, map[string]any{"url": value("https://hook.example.test/pager")}))
			g := e.do(t, http.MethodGet, cpRoute+"/pager", "")
			if h, _ := g.body["health"].(map[string]any); g.status != http.StatusOK || h == nil || h["reason"] != nil || h["windowSeconds"] != float64(3600) ||
				h["state"] != "unknown" {
				t.Fatalf("GET before any delivery: %d %s, want health without a reason", g.status, g.raw)
			}
			id := storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE uid = 'pager'")
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path,
				contact_point_id, attempt, status, reason, error_class, fencing)
				VALUES ($1, 13, now() - interval '2 minutes', $2, '\x00', 'default', '{default}', $3::uuid, 1, 'failed', 'denied_cidr', 'internal', 1)`,
				uuid.UUID(e.org), uuid.New(), id)
			g = e.do(t, http.MethodGet, cpRoute+"/pager", "")
			h, _ := g.body["health"].(map[string]any)
			if h["reason"] != "denied_cidr" || h["reasonAt"] == nil || h["failed"] != float64(1) || h["state"] != "failing" {
				t.Fatalf("GET after a refusal: %s, want health reason denied_cidr", g.raw)
			}
			p := e.do(t, http.MethodPut, cpRoute+"/pager", string(g.raw), "If-Match", `"1"`)
			if p.status != http.StatusOK || p.body["changed"] != false {
				t.Fatalf("PUT of the GET body: %d %s, want 200 unchanged", p.status, p.raw)
			}
		})
	}
}
