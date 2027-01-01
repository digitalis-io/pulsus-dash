//go:build itest

package main

import (
	"net/http"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:audit-refusals-stop (T11-017, T19-008): what was refused since the last write is in the audit log when the server has stopped, without an address while
// server.trusted_proxies isn't set.
func TestServeWritesRefusalsAtStop(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, env := migratedDB(t, c, "")
			s := startServe(t, cfg, env)
			s.waitReady(t)
			for range 3 {
				r, err := http.NewRequest("GET", "http://"+s.addr+"/api/dash/v1/boards", nil)
				if err != nil {
					t.Fatal(err)
				}
				r.Header.Set("Authorization", "Bearer somebody")
				resp, err := http.DefaultClient.Do(r) // #nosec G704 -- the test's own server
				if err != nil {
					t.Fatal(err)
				}
				_ = resp.Body.Close()
				if resp.StatusCode != 401 {
					t.Fatalf("status %d", resp.StatusCode)
				}
			}
			const q = "SELECT concat_ws(' ', count(*), max(diff->>'count'), max(host(ip)), max(diff->'addresses'->>0)) FROM audit_events WHERE action = 'token.refused'"
			if got := storetest.QueryString(t, db.SuperURL, q); got != "0" {
				t.Errorf("before the stop: %q", got)
			}
			s.stop(t)
			if got := storetest.QueryString(t, db.SuperURL, q); got != "1 3" {
				t.Errorf("after the stop: %q, want one entry of 3", got)
			}
		})
	}
}
