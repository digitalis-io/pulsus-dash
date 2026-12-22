//go:build itest

package contacts_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestContactCreateTwice (#801): a create sent again under its uid, because its answer was lost,
// is told uid_taken and never that another contact point has the role it asks for: that other one
// is its own first create. So is one whose first is still being stored. A role that another
// contact point does hold is still refused for a new uid.
func TestContactCreateTwice(t *testing.T) {
	roles := []struct{ name, extra, taken string }{
		{"default", `,"isDefault":true`, "default_taken"},
		{"fallback", `,"isFallback":true`, "fallback_taken"},
		{"heartbeat", `,"isHeartbeat":true`, "heartbeat_taken"},
		{"default and fallback", `,"isDefault":true,"isFallback":true`, "fallback_taken"},
		{"default and heartbeat", `,"isDefault":true,"isHeartbeat":true`, "heartbeat_taken"},
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			refused := func(t *testing.T, r resp, want string) {
				t.Helper()
				if _, reason := errorOf(r); r.status != http.StatusConflict || reason != want {
					t.Errorf("%d %s, want 409 %s", r.status, r.raw, want)
				}
			}
			for _, role := range roles {
				t.Run(role.name, func(t *testing.T) {
					e := newEnv(t, c, envOpts{})
					if r := e.do(t, http.MethodPost, cpRoute, fallbackBody("mine", role.extra)); r.status != http.StatusCreated {
						t.Fatalf("create: %d %s", r.status, r.raw)
					}
					audits := len(e.audits(t))
					refused(t, e.do(t, http.MethodPost, cpRoute, fallbackBody("mine", role.extra)), "uid_taken")
					refused(t, e.do(t, http.MethodPost, cpRoute, fallbackBody("other", role.extra)), role.taken)
					if n := len(e.audits(t)); n != audits {
						t.Errorf("the refusals wrote %d audit rows", n-audits)
					}
				})
				t.Run(role.name+", the first still running", func(t *testing.T) {
					e := newEnv(t, c, envOpts{})
					ctx := itestCtx(t)
					conn, err := pgx.Connect(ctx, e.tdb.SuperURL)
					if err != nil {
						t.Fatal(err)
					}
					defer func() { _ = conn.Close(ctx) }()
					// Both creates have started before either is stored: they wait for the flag lock,
					// or, for the default role, which takes none, for the audit table.
					hold, err := conn.Begin(ctx)
					if err != nil {
						t.Fatal(err)
					}
					if _, err := hold.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('pulsus.cpflags:' || $1::uuid::text, 0))", uuid.UUID(e.org)); err != nil {
						t.Fatal(err)
					}
					if _, err := hold.Exec(ctx, "LOCK TABLE audit_events IN EXCLUSIVE MODE"); err != nil {
						t.Fatal(err)
					}
					answers := make(chan resp, 2)
					for range 2 {
						go func() { answers <- e.do(t, http.MethodPost, cpRoute, fallbackBody("mine", role.extra)) }()
					}
					waitFor(t, 20*time.Second, "both creates wait", func() bool {
						return e.count(t, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") == 2
					})
					if err := hold.Rollback(ctx); err != nil {
						t.Fatal(err)
					}
					a, b := <-answers, <-answers
					if a.status != http.StatusCreated {
						a, b = b, a
					}
					if a.status != http.StatusCreated {
						t.Errorf("no create landed: %d %s", a.status, a.raw)
					}
					refused(t, b, "uid_taken")
				})
			}
			t.Run("deleted since", func(t *testing.T) {
				e := newEnv(t, c, envOpts{})
				if r := e.do(t, http.MethodPost, cpRoute, fallbackBody("mine", `,"isFallback":true`)); r.status != http.StatusCreated {
					t.Fatalf("create: %d %s", r.status, r.raw)
				}
				if r := e.do(t, http.MethodDelete, cpRoute+"/mine", "", "If-Match", `"1"`); r.status != http.StatusNoContent {
					t.Fatalf("delete: %d %s", r.status, r.raw)
				}
				if r := e.do(t, http.MethodPost, cpRoute, fallbackBody("other", `,"isFallback":true`)); r.status != http.StatusCreated {
					t.Fatalf("create the next fallback: %d %s", r.status, r.raw)
				}
				refused(t, e.do(t, http.MethodPost, cpRoute, fallbackBody("mine", `,"isFallback":true`)), "uid_taken")
			})
			t.Run("beside provisioning", func(t *testing.T) {
				// Provisioning takes the flag lock and then the uid's row; a create under the same uid
				// holds no row while it waits for the lock.
				e := newEnv(t, c, envOpts{})
				fence := e.takeLease(t)
				body := fallbackBody(core.DeploymentHeartbeatUID, `,"isHeartbeat":true`)
				done := make(chan struct{})
				go func() {
					defer close(done)
					for range 30 {
						if _, reason, err := e.provision(t, fence, &contacts.HeartbeatSpec{URL: "https://hb.example.test/x"}); err != nil {
							t.Errorf("provision: %s %v", reason, err)
						}
					}
				}()
				for range 30 {
					if r := e.do(t, http.MethodPost, cpRoute, body); r.status != http.StatusConflict && r.status != http.StatusCreated {
						t.Errorf("create: %d %s", r.status, r.raw)
					}
				}
				<-done
			})
		})
	}
}
