//go:build itest

package main

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// oldVersionsMigration is the migration of the delete that looks only at policy versions that can
// still send (#771).
const oldVersionsMigration = 44

// TestOldVersionsOldBinary (#771): the previous release on this schema. With its delivery off it
// deletes a contact point that only a version in between names, and not the one of the version in use.
// With its delivery on, the trigger sees that its dispatcher works.
func TestOldVersionsOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= oldVersionsMigration {
		t.Skip("the previous release has migration 44")
	}
	const cps = "/api/dash/v1/alerting/contact-points"
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPolicyEnv(t, c)
			old := startOldLeader(t, bin, p.db, p.org.String(), p.kek, deliveryOff)
			for _, uid := range []string{"used", "between", "newest"} {
				body := []byte(`{"uid":"` + uid + `","name":"` + uid + `","integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + p.rc.URL + `/x"}}}]}`)
				if code, _, b := doAt(t, old.addr, "POST", cps, body); code != 201 {
					t.Fatalf("old create = %d %s", code, b)
				}
				p.save(t, `{"receiver":"`+uid+`","routes":[]}`)
			}
			p.exec(t, "INSERT INTO dispatch_state (org_id, enabled_at, policy_version) VALUES ($1, now(), 1)", uuid.UUID(p.org))
			dispatching := func() string {
				return storetest.QueryString(t, p.db.SuperURL, "SELECT pulsus_dispatching($1)::text", uuid.UUID(p.org))
			}
			wait := func(what, sql string) {
				t.Helper()
				for end := time.Now().Add(30 * time.Second); storetest.QueryString(t, p.db.SuperURL, sql) != "true"; time.Sleep(100 * time.Millisecond) {
					if time.Now().After(end) {
						t.Fatalf("%s did not happen", what)
					}
				}
			}
			wait("the old release's lease", "SELECT (expires_at > now())::text FROM job_leases WHERE job_key = 'alerting/leader'")
			if got := dispatching(); got != "false" {
				t.Errorf("a dispatcher works with delivery off: %s", got)
			}
			del := func(uid string) int {
				_, h, _ := doAt(t, old.addr, "GET", cps+"/"+uid, nil)
				code, _, _ := doAt(t, old.addr, "DELETE", cps+"/"+uid, nil, "If-Match", h.Get("ETag"))
				return code
			}
			if code := del("used"); code < 400 {
				t.Errorf("the old release deleted the contact point of the version in use (%d)", code)
			}
			if code := del("between"); code != 204 {
				t.Errorf("the old release's delete of the version in between's = %d, want 204", code)
			}
			old.stop()

			old = startOldLeader(t, bin, p.db, p.org.String(), p.kek)
			defer old.stop()
			wait("the old release's first pass", "SELECT pulsus_dispatching(id)::text FROM orgs ORDER BY pulsus_dispatching(id) DESC LIMIT 1")
			if got := dispatching(); got != "true" {
				t.Errorf("the old release's dispatcher is not seen: %s", got)
			}
		})
	}
}
