//go:build itest

package main

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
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
			refuse(t, s, 3)
			const q = "SELECT concat_ws(' ', count(*), max(diff->>'count'), max(host(ip)), max(diff->'addresses'->>0)) FROM audit_events WHERE action = 'token.refused'"
			if got := storetest.QueryString(t, db.SuperURL, q); got != "0" {
				t.Errorf("before the stop: %q", got)
			}
			s.stop(t)
			if got := storetest.QueryString(t, db.SuperURL, q); got != "1 3" {
				t.Errorf("after the stop: %q, want one entry of 3", got)
			}

			// Somebody holds the log's lock for longer than the grace: the server stops all the same, and says what the log lacks.
			s = startServe(t, cfg, append(env, "PULSUS_DASH_SERVER_SHUTDOWN_GRACE=2s"))
			s.waitReady(t)
			refuse(t, s, 2)
			odb, err := store.Open(context.Background(), db.AppURL, 1)
			if err != nil {
				t.Fatal(err)
			}
			defer odb.Close()
			install, err := odb.InstallState(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			if err := odb.Tx(context.Background(), install.BootstrapOrg, func(ctx context.Context, tx *store.OrgTx) error {
				if err := tx.LockAudit(ctx); err != nil {
					return err
				}
				began := time.Now()
				s.stop(t)
				if took := time.Since(began); took > 6*time.Second {
					t.Errorf("the stop took %v with a grace of 2 s", took)
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			if got := storetest.QueryString(t, db.SuperURL, q); got != "1 3" || !strings.Contains(s.stderr.String(), `"msg":"audit_refusals_not_written"`) {
				t.Errorf("after the second stop: %q; %s", got, s.stderr.String())
			}
		})
	}
}

// refuse sends n requests that are refused for their token.
func refuse(t *testing.T, s *served, n int) {
	t.Helper()
	// A connection that is open and was never used would hold up the stop.
	c := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	for range n {
		r, err := http.NewRequest("GET", "http://"+s.addr+"/api/dash/v1/boards", nil)
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Authorization", "Bearer somebody")
		resp, err := c.Do(r) // #nosec G704 -- the test's own server
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != 401 {
			t.Fatalf("status %d", resp.StatusCode)
		}
	}
}
