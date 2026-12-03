//go:build itest

package notify_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// seedRule inserts a live rule of the organisation (superuser SQL) and returns its id.
func (e *env) seedRule(t *testing.T) uuid.UUID {
	t.Helper()
	id := uuid.New()
	storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING", uuid.UUID(e.org))
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
		SELECT $1, $2, $3, f.id, gen_random_uuid(), 'Paused rule', 'threshold', 1, 1, 0 FROM folders f WHERE f.org_id = $1 AND f.uid = 'root'`,
		uuid.UUID(e.org), id, "r-"+id.String()[:8])
	return id
}

// TestDeliveryHeldWhilePaused (#632 review r1 #2): a notification whose first attempt was rate
// limited falls due again after its rule was paused: the worker checks the rule before marking
// the attempt, sends nothing and defers the job (no attempt row, last_error "rule paused"); after
// the resume the retry is sent once with the same key.
func TestDeliveryHeldWhilePaused(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				if i == 0 {
					w.Header().Set("Retry-After", "2")
					w.WriteHeader(http.StatusTooManyRequests)
					return
				}
				w.WriteHeader(http.StatusOK)
			})
			rule := e.seedRule(t)
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			n := notifytest.Fixture(1)
			n.Alerts[0].RuleID = rule
			id, key := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
			e.start(t, wopts{pauseRecheck: 500 * time.Millisecond})
			waitFor(t, 30*time.Second, "the rate-limited attempt", func() bool { return rc.count() == 1 })
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", rule)
			time.Sleep(4 * time.Second) // past the 2 s Retry-After, several rechecks
			if got := rc.count(); got != 1 {
				t.Fatalf("receiver got %d requests while the rule was paused, want 1 (the attempt before the pause)", got)
			}
			if js := e.job(t, id); js.status != "pending" || js.lastErr != "rule paused" || js.attempt != 1 {
				t.Fatalf("job while paused %+v, want pending, last_error rule paused, attempt 1", js)
			}
			if rows := e.rows(t, id); len(rows) != 1 {
				t.Fatalf("rows while paused %+v, want the one rate-limited attempt", rows)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = false WHERE id = $1", rule)
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			if js := e.job(t, id); js.status != "delivered" || rc.count() != 2 || rc.keys()[quotedKey(key)] != 2 {
				t.Fatalf("after the resume: job %+v, %d requests, keys %v; want delivered, 2 with one key", js, rc.count(), rc.keys())
			}
		})
	}
}
