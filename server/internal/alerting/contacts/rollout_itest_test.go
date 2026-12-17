//go:build itest

package contacts_test

import (
	"crypto/rand"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The webhook_auth_v1 roll-out (#602 §4, §8 risk 2): the save gate on the capability's
// activation, the hiding of the jobs of client-certificate and OAuth2 integrations from sessions
// without the capability, and the enqueue and save interleavings.

// setActivation sets the capability's activation row (state, and last_noncapable_at ago d, or
// NULL with d < 0).
func (e *env) setActivation(t *testing.T, state string, d time.Duration) {
	t.Helper()
	if d < 0 {
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE capability_activation SET state = $1, since = now(), last_noncapable_at = NULL WHERE cap = 'webhook_auth_v1'", state)
		return
	}
	storetest.Exec(t, e.tdb.SuperURL, `UPDATE capability_activation SET state = $1, since = now(),
		last_noncapable_at = now() - make_interval(secs => $2) WHERE cap = 'webhook_auth_v1'`, state, d.Seconds())
}

func (e *env) activation(t *testing.T) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, "SELECT state FROM capability_activation WHERE cap = 'webhook_auth_v1'")
}

// oldMember heartbeats a member of an earlier release (rate_limits_v1 only).
func (e *env) oldMember(t *testing.T, id uuid.UUID) error {
	t.Helper()
	return e.db.Heartbeat(itestCtx(t), core.Member{Instance: id, Name: "old", Roles: []string{"api"}, Version: "0.9.0", StartedAt: time.Now(),
		Capabilities: []string{core.CapRateLimitsV1}})
}

// oauthSettings is an OAuth2 webhook's settings for the TLS receiver rc and the token URL.
func oauthSettings(t *testing.T, rc *receiver, tokenURL string) map[string]any {
	t.Helper()
	return hookTo(t, rc, map[string]any{"auth": map[string]any{"kind": "oauth2", "tokenUrl": tokenURL, "clientId": "dash",
		"clientSecret": value("client-secret-0123")}})
}

// session is a pulsus_app transaction bound to the organisation as a binary of this release
// (caps) or an earlier one (no pulsus.caps).
type session struct{ b *storetest.BoundTx }

func (e *env) session(t *testing.T, caps bool) *session {
	t.Helper()
	c := ""
	if caps {
		c = core.CapWebhookAuthV1
	}
	return &session{b: storetest.OpenBoundTx(t, e.tdb.AppURL, e.org, c)}
}

// insertJob inserts a pending job of the integration (as an older or a current producer does).
func (s *session) insertJob(org core.OrgID, cp uuid.UUID, uid string) (uuid.UUID, error) {
	id := uuid.New()
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	_, err := s.b.Exec(`INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, kind, due_at,
		max_attempts, timeout_ms, expires_at, fencing, payload) VALUES ($1, $2, $3, $4, $5, 0, 'notification', now(), 3, 5000, now() + interval '1 hour', 1, '{}')`,
		uuid.UUID(org), id, key, cp, uid)
	return id, err
}

// claimAll claims every due job of the organisation as an older worker's claim would, and
// returns how many it took.
func (s *session) claimAll(org core.OrgID) (int64, error) {
	return s.b.Exec(`UPDATE delivery_jobs SET claim_token = claim_token + 1, claim_expires_at = now() + interval '1 minute'
		WHERE org_id = $1 AND done_at IS NULL AND due_at <= now() AND (claim_expires_at IS NULL OR claim_expires_at <= now())`, uuid.UUID(org))
}

func (s *session) commit() { s.b.Commit() }

// needs is the job's needs_webhook_auth.
func (e *env) needs(t *testing.T, job uuid.UUID) string {
	t.Helper()
	return storetest.QueryString(t, e.tdb.SuperURL, "SELECT needs_webhook_auth::text FROM delivery_jobs WHERE id = $1", job)
}

// cpID is the contact point's id.
func (e *env) cpID(t *testing.T, uid string) uuid.UUID {
	t.Helper()
	return uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE uid = $1", uid))
}

// oldCannotTouch fails unless a session without the capability claims none of the jobs and an
// UPDATE of each by id changes no row.
func (e *env) oldCannotTouch(t *testing.T, jobs ...uuid.UUID) {
	t.Helper()
	old := e.session(t, false)
	defer old.b.Rollback()
	if n, err := old.claimAll(e.org); err != nil || n != 0 {
		t.Errorf("an older worker claimed %d jobs (%v), want 0", n, err)
	}
	for _, j := range jobs {
		n, err := old.b.Exec("UPDATE delivery_jobs SET status = 'failed', done_at = now() WHERE id = $1", j)
		if err != nil || n != 0 {
			t.Errorf("an older worker's UPDATE of %v changed %d rows (%v), want 0", j, n, err)
		}
	}
}

// TestRolloutGate (#602 §4, §8 risk 2): the save gate and the RLS hiding across a rolling
// upgrade and a rollback.
func TestRolloutGate(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			e.setActivation(t, "active", -1)
			// (1) An older heartbeat while a save holds the activation FOR SHARE: it waits for the
			// save's commit, then deactivates.
			inGate, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			contacts.SetHooks(e.svc, contacts.Hooks{AfterGate: func() {
				once.Do(func() {
					close(inGate)
					<-release
				})
			}})
			saved := make(chan resp, 1)
			go func() {
				saved <- e.do(t, http.MethodPost, cpRoute, newCP("oauth", 10, oauthSettings(t, rc, rc.URL+"/token")).json(t))
			}()
			select {
			case <-inGate:
			case <-time.After(30 * time.Second):
				t.Fatal("the save never reached the gate")
			}
			old := uuid.New()
			hb := make(chan error, 1)
			go func() { hb <- e.oldMember(t, old) }()
			select {
			case err := <-hb:
				t.Fatalf("the older heartbeat did not wait for the save (%v)", err)
			case <-time.After(500 * time.Millisecond):
			}
			close(release)
			if r := <-saved; r.status != http.StatusCreated {
				t.Fatalf("the save: %d %s", r.status, r.raw)
			}
			if err := <-hb; err != nil {
				t.Fatal(err)
			}
			contacts.SetHooks(e.svc, contacts.Hooks{})
			if st := e.activation(t); st != "deactivated" {
				t.Errorf("activation %q after the older heartbeat, want deactivated", st)
			}
			cur := e.session(t, true)
			saveJob, err := cur.insertJob(e.org, e.cpID(t, "oauth"), "a1")
			if err != nil {
				t.Fatal(err)
			}
			cur.commit()
			// (2) A save while the older member is live: refused.
			r := e.do(t, http.MethodPost, cpRoute, newCP("oauth2", 10, oauthSettings(t, rc, rc.URL+"/token")).json(t))
			if r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/integrations/0/settings/auth/kind contact.webhook.rollout_pending") {
				t.Errorf("save with an older member live: %d %v, want rollout_pending at auth/kind", r.status, fields(r))
			}
			if _, err := e.db.ActivateCap(itestCtx(t), core.CapWebhookAuthV1); err != nil {
				t.Fatal(err)
			}
			if st := e.activation(t); st == "active" {
				t.Error("activated while an older member is live")
			}
			// (3) The older member deleted: still refused until ttl + lease after its last heartbeat.
			storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM members WHERE instance = $1", old)
			if _, err := e.db.ActivateCap(itestCtx(t), core.CapWebhookAuthV1); err != nil {
				t.Fatal(err)
			}
			certPEM, keyPEM := clientPairPEM(t, "pulsus-a")
			cert := newCP("mtls", 10, hookTo(t, rc, map[string]any{"tls": map[string]any{"caCertPem": rc.pemOf(), "clientCert": value(certPEM),
				"clientKey": value(keyPEM)}}))
			if r := e.do(t, http.MethodPost, cpRoute, cert.json(t)); r.status != http.StatusUnprocessableEntity ||
				!contains(fields(r), "/integrations/0/settings/tls/clientCert contact.webhook.rollout_pending") {
				t.Errorf("save within ttl + lease: %d %v, want rollout_pending at tls/clientCert", r.status, fields(r))
			}
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE capability_activation SET last_noncapable_at = now() - make_interval(secs => $1)
				WHERE cap = 'webhook_auth_v1'`, (core.MemberLiveness + store.ClaimLeaseMax + time.Second).Seconds())
			if ok, err := e.db.ActivateCap(itestCtx(t), core.CapWebhookAuthV1); err != nil || !ok {
				t.Fatalf("ActivateCap after ttl + lease: %v %v, want activated", ok, err)
			}
			if r := e.do(t, http.MethodPost, cpRoute, cert.json(t)); r.status != http.StatusCreated {
				t.Errorf("save after activation: %d %s", r.status, r.raw)
			}
			// (4) A rollback: an older worker sees none of the hidden jobs.
			if e.needs(t, saveJob) != "true" {
				t.Errorf("the saved integration's job needs_webhook_auth %s, want true", e.needs(t, saveJob))
			}
			e.oldCannotTouch(t, saveJob)
			// (5) An older producer's insert for an OAuth2 integration succeeds and is hidden.
			oldP := e.session(t, false)
			j, err := oldP.insertJob(e.org, e.cpID(t, "oauth"), "a1")
			if err != nil {
				t.Fatalf("an older producer's insert: %v", err)
			}
			oldP.commit()
			if e.needs(t, j) != "true" {
				t.Errorf("the older producer's job needs_webhook_auth %s, want true", e.needs(t, j))
			}
			e.oldCannotTouch(t, j)
		})
	}
}

// TestEnqueueRacesSave (#602 §4, §8 risk 2): an enqueue racing a save that switches an
// integration to OAuth2 ends flagged in every order, from a current or an older producer.
func TestEnqueueRacesSave(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			e.setActivation(t, "active", -1)
			var jobs []uuid.UUID
			for i, tc := range []struct {
				caps      bool
				saveFirst bool
			}{{true, true}, {false, true}, {true, false}, {false, false}} {
				uid := "race-" + string(rune('a'+i))
				e.create(t, newCP(uid, 10, hookTo(t, rc, nil)))
				cp := e.cpID(t, uid)
				switchTo := newCP(uid, 10, oauthSettings(t, rc, rc.URL+"/token"))
				var job uuid.UUID
				if tc.saveFirst {
					// The save holds the contact point FOR UPDATE; the enqueue waits in its trigger and
					// reads the committed settings.
					inGate, release := make(chan struct{}), make(chan struct{})
					var once sync.Once
					contacts.SetHooks(e.svc, contacts.Hooks{AfterGate: func() { once.Do(func() { close(inGate); <-release }) }})
					saved := make(chan resp, 1)
					go func() { saved <- e.do(t, http.MethodPut, cpRoute+"/"+uid, switchTo.json(t), "If-Match", `"1"`) }()
					<-inGate
					s := e.session(t, tc.caps)
					inserted := make(chan error, 1)
					go func() {
						var err error
						job, err = s.insertJob(e.org, cp, "a1")
						inserted <- err
					}()
					select {
					case err := <-inserted:
						t.Fatalf("case %d: the enqueue did not wait for the save (%v)", i, err)
					case <-time.After(300 * time.Millisecond):
					}
					close(release)
					if r := <-saved; r.status != http.StatusOK {
						t.Fatalf("case %d: save %d %s", i, r.status, r.raw)
					}
					if err := <-inserted; err != nil {
						t.Fatal(err)
					}
					s.commit()
					contacts.SetHooks(e.svc, contacts.Hooks{})
				} else {
					// The enqueue inserted first and has not committed: the save waits for it, then
					// HideAuthJobs flags it.
					s := e.session(t, tc.caps)
					var err error
					if job, err = s.insertJob(e.org, cp, "a1"); err != nil {
						t.Fatal(err)
					}
					saved := make(chan resp, 1)
					go func() { saved <- e.do(t, http.MethodPut, cpRoute+"/"+uid, switchTo.json(t), "If-Match", `"1"`) }()
					select {
					case r := <-saved:
						t.Fatalf("case %d: the save did not wait for the enqueue: %d %s", i, r.status, r.raw)
					case <-time.After(300 * time.Millisecond):
					}
					s.commit()
					if r := <-saved; r.status != http.StatusOK {
						t.Fatalf("case %d: save %d %s", i, r.status, r.raw)
					}
				}
				if e.needs(t, job) != "true" {
					t.Errorf("case %d (caps %v, save first %v): needs_webhook_auth %s, want true", i, tc.caps, tc.saveFirst, e.needs(t, job))
				}
				jobs = append(jobs, job)
			}
			e.oldCannotTouch(t, jobs...)
		})
	}
}
