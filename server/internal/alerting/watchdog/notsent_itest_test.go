//go:build itest

package watchdog

import (
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// oauthFallback seeds an OAuth2 webhook fallback posting to a TLS receiver, with a TLS token
// endpoint answering answers[i] to request i (the last repeating); it returns the contact point.
func (e *henv) oauthFallback(t *testing.T, answers ...func(http.ResponseWriter)) uuid.UUID {
	t.Helper()
	rc := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(rc.Close)
	var n atomic.Int64
	ep := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		i := int(n.Add(1) - 1)
		answers[min(i, len(answers)-1)](w)
	}))
	t.Cleanup(ep.Close)
	ca := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: rc.Certificate().Raw}))
	id := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Name: "fb", Retries: 10, TimeoutSeconds: 5,
		Hook: notifytest.Hook{URL: rc.URL + "/fb", CACertPEM: ca, OAuth2: &notifytest.OAuth2{TokenURL: ep.URL + "/token", ClientID: "dash", Secret: "s3cret"}}})
	e.setFallback(t, id, true)
	return id
}

func grantFor(expiresIn int) func(http.ResponseWriter) {
	return func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"tok","token_type":"Bearer","expires_in":`+strconv.Itoa(expiresIn)+`}`)
	}
}

func invalidClient(w http.ResponseWriter) {
	w.WriteHeader(http.StatusUnauthorized)
	_, _ = io.WriteString(w, `{"error":"invalid_client"}`)
}

// laneOf is the lane's recorded job outcome and whether it is unknown.
func (e *henv) laneOf(t *testing.T, job uuid.UUID) string {
	t.Helper()
	return e.q(t, "SELECT coalesce(job_outcome, '') || ' ' || job_unknown::text FROM pipeline_lanes WHERE job_id = $1", job)
}

// TestWatchdogNotSentVsLost (#602, ADR-0085 §3, §4, migration 37's outcome): a lane job that only
// had not_sent marks and then failed is known not delivered; a lane job whose send was lost and
// that then failed stays unknown (possibly delivered), as before.
func TestWatchdogNotSentVsLost(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			// (a) Only not_sent marks: 9 s of the token left at the wire, then invalid_client.
			e := newEnv(t, c)
			e.oauthFallback(t, grantFor(41), invalidClient)
			e.lagRule(t, "lag")
			var advanced atomic.Bool
			e.startWorkerWith(t, func(p notify.HookPoint, _ *notify.HookInfo) bool {
				if p == notify.HookInMark && advanced.CompareAndSwap(false, true) {
					wdClock.Add(32 * time.Second)
				}
				return true
			})
			e.pass(t, e.watchdog(t))
			meta := e.metaJobs(t)[0].ID
			waitFor(t, 60*time.Second, "the lane job to finish", func() bool { return e.q(t, "SELECT status FROM delivery_jobs WHERE id = $1", meta) != "pending" })
			e.stopWorker()
			if got := e.history(t, meta); e.q(t, "SELECT status FROM delivery_jobs WHERE id = $1", meta) != "failed" ||
				e.n(t, "SELECT not_sent_attempts FROM delivery_jobs WHERE id = $1", meta) != 1 {
				t.Fatalf("lane job (a):\n%s\nwant failed after one not_sent mark", got)
			}
			if got := e.laneOf(t, meta); got != "failed false" {
				t.Errorf("lane (a) %q, want failed and known (not unknown)", got)
			}
			// (b) A truly lost send, then invalid_client: unknown, as before.
			e2 := newEnv(t, c)
			e2.oauthFallback(t, grantFor(3600), invalidClient)
			e2.lagRule(t, "lag")
			var killed atomic.Bool
			e2.startWorkerWith(t, func(p notify.HookPoint, _ *notify.HookInfo) bool {
				return p != notify.HookAfterMark || !killed.CompareAndSwap(false, true)
			})
			e2.pass(t, e2.watchdog(t))
			meta2 := e2.metaJobs(t)[0].ID
			e2.waitInFlight(t, meta2)
			e2.stopWorker()
			e2.exec(t, "UPDATE delivery_jobs SET claim_expires_at = now() - interval '1 second' WHERE id = $1", meta2)
			wdClock.Add(3550 * time.Second) // the cached token is due for a refresh
			e2.startWorker(t)
			waitFor(t, 60*time.Second, "the lane job to finish", func() bool {
				return e2.q(t, "SELECT status FROM delivery_jobs WHERE id = $1", meta2) != "pending"
			})
			if got := e2.history(t, meta2); e2.q(t, "SELECT status FROM delivery_jobs WHERE id = $1", meta2) != "failed" ||
				e2.n(t, "SELECT lost_resends FROM delivery_jobs WHERE id = $1", meta2) != 1 {
				t.Fatalf("lane job (b):\n%s\nwant failed after a lost send", got)
			}
			if got := e2.laneOf(t, meta2); got != "failed true" {
				t.Errorf("lane (b) %q, want failed and unknown", got)
			}
		})
	}
}
