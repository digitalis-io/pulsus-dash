//go:build itest

package notify_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/oauth2cc"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The webhook authentication itests (#602, ALR-055, ADR-0085): itest:webhook-mtls and
// itest:webhook-oauth2. Receivers and token endpoints are TLS httptest servers (one certificate,
// trusted through tls.caCertPem); the organisation's token cache runs on a clock the test moves.

// skewClock is the wall clock moved forward by an offset the test adds to.
type skewClock struct{ off atomic.Int64 }

func (c *skewClock) Now() time.Time { return time.Now().Add(time.Duration(c.off.Load())) }

func (c *skewClock) Add(d time.Duration) { c.off.Add(int64(d)) }

// oauthTokens gives the env's organisation its own token cache on a skewed clock.
func (e *env) oauthTokens(t *testing.T) *skewClock {
	t.Helper()
	clk := &skewClock{}
	c, err := oauth2cc.NewCache(oauth2cc.CacheOptions{Now: clk.Now, Version: "1.0.0-test"})
	if err != nil {
		t.Fatal(err)
	}
	tokenCaches.Store(e.org, c)
	t.Cleanup(func() { tokenCaches.Delete(e.org) })
	return clk
}

// enableWebhookAuth activates webhook_auth_v1, as a deployment of capable members does.
func (e *env) enableWebhookAuth(t *testing.T) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE capability_activation SET state = 'active', since = now() WHERE cap = 'webhook_auth_v1'")
}

// tokenEP is a TLS token endpoint: request i (from 0) gets answers[i], the last one repeating.
type tokenEP struct {
	*httptest.Server
	n   atomic.Int64
	mu  sync.Mutex
	ats []time.Time
}

type answerFn func(w http.ResponseWriter, r *http.Request)

func newTokenEP(t *testing.T, answers ...answerFn) *tokenEP {
	t.Helper()
	ep := &tokenEP{}
	ep.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		i := int(ep.n.Add(1) - 1)
		ep.mu.Lock()
		ep.ats = append(ep.ats, time.Now())
		ep.mu.Unlock()
		answers[min(i, len(answers)-1)](w, r)
	}))
	t.Cleanup(ep.Close)
	return ep
}

func (ep *tokenEP) count() int { return int(ep.n.Load()) }

func (ep *tokenEP) times() []time.Time {
	ep.mu.Lock()
	defer ep.mu.Unlock()
	return append([]time.Time(nil), ep.ats...)
}

// tokenSecret is every test's client secret: no row, log or answer may hold it.
const tokenSecret = "client-secret-SENTINEL-0123"

// granted answers an access token valid for expiresIn seconds.
func granted(expiresIn int) answerFn {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"access-SENTINEL-`+strconv.Itoa(expiresIn)+`","token_type":"Bearer","expires_in":`+strconv.Itoa(expiresIn)+`}`)
	}
}

// refused answers code with body and the header pairs kv.
func refused(code int, body string, kv ...string) answerFn {
	return func(w http.ResponseWriter, _ *http.Request) {
		for i := 0; i+1 < len(kv); i += 2 {
			w.Header().Set(kv[i], kv[i+1])
		}
		w.WriteHeader(code)
		_, _ = io.WriteString(w, body)
	}
}

// times repeats a n times.
func times(n int, a answerFn) []answerFn {
	out := make([]answerFn, n)
	for i := range out {
		out[i] = a
	}
	return out
}

// newTLSReceiver is newReceiver over TLS (cfg: the server's TLS settings, nil for the defaults).
func newTLSReceiver(t *testing.T, cfg *tls.Config, answer func(i int, w http.ResponseWriter, r *http.Request)) *receiver {
	t.Helper()
	rc := &receiver{}
	rc.Server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		rc.mu.Lock()
		i := len(rc.reqs)
		rc.reqs = append(rc.reqs, req{at: time.Now(), header: r.Header.Clone(), body: b, path: r.URL.RequestURI()})
		rc.mu.Unlock()
		answer(i, w, r)
	}))
	rc.TLS = cfg
	rc.StartTLS()
	t.Cleanup(rc.Close)
	return rc
}

// caOf is a TLS httptest server's certificate as PEM (every httptest TLS server's).
func caOf(s *httptest.Server) string {
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: s.Certificate().Raw}))
}

// oauthCP seeds an OAuth2 webhook to rc with the token endpoint ep and returns its id.
func (e *env) oauthCP(t *testing.T, rc *receiver, ep *tokenEP, retries int) uuid.UUID {
	t.Helper()
	return notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: retries, TimeoutSeconds: 5,
		Hook: notifytest.Hook{URL: rc.URL + "/hook", CACertPEM: caOf(rc.Server),
			OAuth2: &notifytest.OAuth2{TokenURL: ep.URL + "/token", ClientID: "dash", Secret: tokenSecret}}})
}

// authState is a job's #602 accounting.
type authState struct {
	status, lastErr, tokenClass, tokenReason string
	tokenStatus                              string
	tokenAttempts, notSent, lost, attempt    int64
	receiverUnknown, needs                   bool
}

func (e *env) auth(t *testing.T, id uuid.UUID) authState {
	t.Helper()
	r := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT status, coalesce(last_error, ''), coalesce(token_class, ''), coalesce(token_reason, ''),
		coalesce(token_status::text, ''), token_attempts::text, not_sent_attempts::text, lost_resends::text, attempt::text,
		receiver_unknown::text, needs_webhook_auth::text FROM delivery_jobs WHERE id = $1`, id)
	if len(r) != 1 {
		t.Fatalf("job %v: %d rows", id, len(r))
	}
	s := authState{status: r[0][0], lastErr: r[0][1], tokenClass: r[0][2], tokenReason: r[0][3], tokenStatus: r[0][4],
		receiverUnknown: r[0][9] == "true", needs: r[0][10] == "true"}
	s.tokenAttempts, _ = strconv.ParseInt(r[0][5], 10, 64)
	s.notSent, _ = strconv.ParseInt(r[0][6], 10, 64)
	s.lost, _ = strconv.ParseInt(r[0][7], 10, 64)
	s.attempt, _ = strconv.ParseInt(r[0][8], 10, 64)
	return s
}

// expireClaim ends the job's claim now (a crashed worker's claim, without the wait).
func (e *env) expireClaim(t *testing.T, id uuid.UUID) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET claim_expires_at = now() - interval '1 second' WHERE id = $1 AND claim_expires_at IS NOT NULL", id)
}

// park makes a pending job due in an hour; unpark makes it due now.
func (e *env) park(t *testing.T, id uuid.UUID) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET due_at = now() + interval '1 hour' WHERE id = $1", id)
}

func (e *env) unpark(t *testing.T, id uuid.UUID) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET due_at = now() WHERE id = $1", id)
}

// enqueueAt enqueues j for the contact point's integration uid at idx.
func (e *env) enqueueAt(t *testing.T, cp uuid.UUID, uid string, idx int16, j notifytest.Job) uuid.UUID {
	t.Helper()
	payload, err := json.Marshal(j.Notification)
	if err != nil {
		t.Fatal(err)
	}
	id := uuid.New()
	nk := make([]byte, 16)
	_, _ = rand.Read(nk)
	err = e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
		_, err := tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{{ID: id, IdemKey: notify.JobKey(nk, int(idx)), ContactPointID: cp, IntegrationUID: uid,
			IntegrationIdx: idx, IntegrationKind: "webhook", Kind: "notification", MaxAttempts: 3, TimeoutMs: 5000, Lifetime: time.Hour, Fencing: 1, Payload: payload}})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// clientCert is a self-signed client certificate (common name cn) and its key, both PEM.
func clientCert(t *testing.T, cn string) (certPEM, keyPEM string, cert *x509.Certificate) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: cn},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
		KeyUsage: x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	kd, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err = x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: kd})), cert
}

func webhookSchema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "wire", "schemas", "webhook-v4.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatalf("compile schema: %v", err)
	}
	return sch
}

// TestWebhookMTLSDelivery (itest:webhook-mtls, #602, ALR-055): a client certificate saved through
// the contact-point service reaches a TLS 1.2 receiver that requires one; the integration without
// a certificate fails the handshake (class tls) and never reaches the handler.
func TestWebhookMTLSDelivery(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			e.enableWebhookAuth(t)
			certPEM, keyPEM, cert := clientCert(t, "pulsus-a")
			pool := x509.NewCertPool()
			pool.AddCert(cert)
			var mu sync.Mutex
			var peers []string
			// TLS 1.2: a missing client certificate fails the handshake itself (§8 risk 5).
			rc := newTLSReceiver(t, &tls.Config{ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: pool, MaxVersion: tls.VersionTLS12}, // #nosec G402 -- pinned for the test
				func(_ int, w http.ResponseWriter, r *http.Request) {
					mu.Lock()
					if r.TLS != nil && len(r.TLS.PeerCertificates) > 0 {
						peers = append(peers, r.TLS.PeerCertificates[0].Subject.CommonName)
					}
					mu.Unlock()
					w.WriteHeader(http.StatusOK)
				})
			ca := caOf(rc.Server)
			body, _ := json.Marshal(map[string]any{"uid": "mtls", "name": "mTLS", "delivery": map[string]any{"retries": 0, "timeoutSeconds": 5},
				"integrations": []map[string]any{
					{"uid": "a1", "kind": "webhook", "settings": map[string]any{"url": map[string]any{"value": rc.URL + "/hook"},
						"tls": map[string]any{"caCertPem": ca, "clientCert": map[string]any{"value": certPEM}, "clientKey": map[string]any{"value": keyPEM}}}},
					{"uid": "a2", "kind": "webhook", "settings": map[string]any{"url": map[string]any{"value": rc.URL + "/hook"},
						"tls": map[string]any{"caCertPem": ca}}}}})
			svc := contacts.New(e.db, e.sec, e.logger, true, nil)
			cpv, err := svc.CreateContactPoint(itestCtx(t), &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), Principal: core.LocalPrincipal, RequestID: "itest"}, body)
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			cpID := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE uid = $1", cpv.UID))
			a := e.enqueueAt(t, cpID, "a1", 0, notifytest.Job{Notification: notifytest.Fixture(1)})
			b := e.enqueueAt(t, cpID, "a2", 1, notifytest.Job{Notification: notifytest.Fixture(1)})
			e.start(t, wopts{})
			waitFor(t, claimWait, "both jobs to finish", func() bool { return e.done(t, a)() && e.done(t, b)() })
			if st := e.auth(t, a); st.status != "delivered" || !st.needs {
				t.Errorf("job a1 %+v, want delivered and needing webhook_auth_v1", st)
			}
			mu.Lock()
			got := strings.Join(peers, ",")
			mu.Unlock()
			if got != "pulsus-a" {
				t.Errorf("peers %q, want pulsus-a once", got)
			}
			reqs := rc.all()
			if len(reqs) != 1 {
				t.Fatalf("%d requests reached the handler, want 1", len(reqs))
			}
			inst, err := jsonschema.UnmarshalJSON(strings.NewReader(string(reqs[0].body)))
			if err != nil {
				t.Fatal(err)
			}
			if err := webhookSchema(t).Validate(inst); err != nil {
				t.Errorf("body is not v4-valid: %v", err)
			}
			rows := e.rows(t, b)
			if j := e.job(t, b); j.status != "failed" || len(rows) != 1 || rows[0].class != "tls" {
				t.Errorf("job a2 %+v rows %+v, want failed with one tls row", j, rows)
			}
			secretstest.AssertAbsent(t, []byte(keyPEM[40:80]), e.dump(t)...)
		})
	}
}

// TestWebhookOAuth2Delivery (itest:webhook-oauth2, ADR-0085): three notifications take one token
// request; every receiver request has its one attempt row; no token request has a row.
func TestWebhookOAuth2Delivery(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			e.oauthTokens(t)
			ep := newTokenEP(t, granted(3600))
			rc := newTLSReceiver(t, nil, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
			cp := e.oauthCP(t, rc, ep, 5)
			var ids []uuid.UUID
			for range 3 {
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
				ids = append(ids, id)
			}
			e.start(t, wopts{workers: 1})
			for _, id := range ids {
				waitFor(t, claimWait, "the job to finish", e.done(t, id))
				st, rows := e.auth(t, id), e.rows(t, id)
				if st.status != "delivered" || st.attempt != 1 || st.tokenAttempts != 0 || !st.needs || len(rows) != 1 ||
					rows[0].attempt != 1 || rows[0].status != "delivered" {
					t.Errorf("job %+v rows %+v, want delivered at attempt 1 with one row", st, rows)
				}
			}
			if n := ep.count(); n != 1 {
				t.Errorf("%d token requests, want 1", n)
			}
			for _, r := range rc.all() {
				if r.header.Get("Authorization") != "Bearer access-SENTINEL-3600" {
					t.Errorf("Authorization %q, want the token", r.header.Get("Authorization"))
				}
			}
			if rc.count() != 3 {
				t.Errorf("%d receiver requests, want 3", rc.count())
			}
			secretstest.AssertAbsent(t, []byte(tokenSecret), e.dump(t)...)
			secretstest.AssertAbsent(t, []byte("access-SENTINEL"), e.dump(t)...)
		})
	}
}

// TestTokenFailures (itest:webhook-oauth2, ADR-0085 §1 and §3): a permanent token answer fails the
// job with no attempt row; retryable ones are retried under their own cap; a 429's Retry-After is
// kept.
func TestTokenFailures(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			e.oauthTokens(t)
			rc := newTLSReceiver(t, nil, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
			job := func(ep *tokenEP) uuid.UUID {
				id, _ := notifytest.Enqueue(t, e.db, e.org, e.oauthCP(t, rc, ep, 2), notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 3})
				return id
			}
			invalid := newTokenEP(t, refused(401, `{"error":"invalid_client","error_description":"SENTINEL"}`))
			twice := newTokenEP(t, append(times(2, refused(503, "down")), granted(3600))...)
			always := newTokenEP(t, refused(503, "down"))
			limited := newTokenEP(t, refused(429, "", "Retry-After", "2"), granted(3600))
			a, b, cc, d := job(invalid), job(twice), job(always), job(limited)
			e.start(t, wopts{})
			for _, id := range []uuid.UUID{a, b, cc, d} {
				waitFor(t, claimWait, "the job to finish", e.done(t, id))
			}
			if st := e.auth(t, a); st.status != "failed" || st.tokenClass != "oauth2_token" || st.tokenReason != "invalid_client" ||
				st.tokenStatus != "401" || st.lastErr != "send failed: token endpoint answered HTTP 401 (invalid_client)" || len(e.rows(t, a)) != 0 {
				t.Errorf("invalid_client: %+v, %d rows; want failed oauth2_token invalid_client and no row", st, len(e.rows(t, a)))
			}
			if st := e.auth(t, b); st.status != "delivered" || st.tokenAttempts != 2 || len(e.rows(t, b)) != 1 {
				t.Errorf("503 twice: %+v, %d rows; want delivered with token_attempts 2 and one row", st, len(e.rows(t, b)))
			}
			if st := e.auth(t, cc); st.status != "failed" || st.tokenClass != "oauth2_token" || st.tokenAttempts != 3 || len(e.rows(t, cc)) != 0 ||
				always.count() != 3 {
				t.Errorf("503 always: %+v, %d token requests; want failed oauth2_token after 3", st, always.count())
			}
			ts := limited.times()
			if st := e.auth(t, d); st.status != "delivered" || len(ts) != 2 || ts[1].Sub(ts[0]) < 2*time.Second {
				t.Errorf("429: %+v, token requests at %v; want the retry no earlier than 2 s later", st, ts)
			}
			if rc.count() != 2 {
				t.Errorf("%d receiver requests, want 2 (the delivered jobs)", rc.count())
			}
			secretstest.AssertAbsent(t, []byte("SENTINEL"), e.dump(t)...)
		})
	}
}

// loseMark runs a worker that dies after its first send mark of the job, ends its claim and returns
// when the mark is in_flight with the claim expired.
func (e *env) loseMark(t *testing.T, id uuid.UUID) {
	t.Helper()
	var a atomic.Pointer[running]
	ready := make(chan struct{})
	a.Store(e.start(t, wopts{workers: 1, at: killAt(notify.HookAfterMark, 1, func() { <-ready; a.Load().kill() })}))
	close(ready)
	waitFor(t, claimWait, "the first mark", func() bool { return len(e.rows(t, id)) == 1 })
	a.Load().stop()
	e.expireClaim(t, id)
}

// TestLostAttemptThenTokenFailures (ADR-0085 §3): after a lost receiver mark, token failures are
// retried beyond their cap until a resend with the same key delivers and clears the flag; with a
// short lifetime the job expires, never failed.
func TestLostAttemptThenTokenFailures(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			clk := e.oauthTokens(t)
			rc := newTLSReceiver(t, nil, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
			ep := newTokenEP(t, append(append([]answerFn{granted(3600)}, times(5, refused(503, "down"))...), granted(3600))...)
			id, key := notifytest.Enqueue(t, e.db, e.org, e.oauthCP(t, rc, ep, 1), notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 2})
			e.loseMark(t, id)
			clk.Add(3550 * time.Second) // the cached token is due for a refresh: the next claim requests
			var unknownSeen atomic.Bool
			wb := e.start(t, wopts{at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p == notify.HookAfterToken && info.Job == id && e.auth(t, id).receiverUnknown && e.auth(t, id).tokenAttempts >= 1 {
					unknownSeen.Store(true)
				}
				return true
			}})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			wb.stop()
			st := e.auth(t, id)
			if st.status != "delivered" || st.tokenAttempts != 5 || st.lost != 1 || st.receiverUnknown {
				t.Errorf("job %+v, want delivered after 5 token retries beyond the cap, lost_resends 1 and the flag cleared", st)
			}
			if !unknownSeen.Load() {
				t.Error("receiver_unknown was not set during the token retries")
			}
			if rc.keyCount(quotedKey(key)) != 1 || rc.count() != 1 {
				t.Errorf("%d receiver requests, want the one resend with the job key", rc.count())
			}
			rows := e.rows(t, id)
			if len(rows) != 2 || rows[0].status != "unknown" || rows[1].status != "delivered" {
				t.Errorf("rows %+v, want unknown then delivered", rows)
			}
			// A short lifetime: the token endpoint's Retry-After is beyond it, so the job expires.
			ep2 := newTokenEP(t, granted(3600), refused(503, "down", "Retry-After", "7200"))
			id2, _ := notifytest.Enqueue(t, e.db, e.org, e.oauthCP(t, rc, ep2, 1), notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 2,
				Lifetime: time.Hour})
			e.loseMark(t, id2)
			clk.Add(3550 * time.Second)
			e.start(t, wopts{})
			waitFor(t, claimWait, "the second job to finish", e.done(t, id2))
			if st := e.auth(t, id2); st.status != "expired" || st.lost != 1 {
				t.Errorf("job %+v, want expired with its lost mark", st)
			}
		})
	}
}

// TestLostThenNotSentThenTokenFailures (ADR-0085 §3, §4): a not_sent mark after a lost one keeps
// the receiver outcome unknown, so token failures still never fail the job.
func TestLostThenNotSentThenTokenFailures(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			clk := e.oauthTokens(t)
			rc := newTLSReceiver(t, nil, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
			ep := newTokenEP(t, append(append([]answerFn{granted(41)}, times(5, refused(503, "down"))...), granted(3600))...)
			id, _ := notifytest.Enqueue(t, e.db, e.org, e.oauthCP(t, rc, ep, 1), notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 2})
			e.loseMark(t, id)
			var advanced atomic.Bool
			var afterNotSent atomic.Int64 // 1: receiver_unknown true after the not_sent mark; 2: false
			e.start(t, wopts{at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				if info == nil || info.Job != id {
					return true
				}
				if p == notify.HookInMark && advanced.CompareAndSwap(false, true) {
					clk.Add(32 * time.Second) // 9 s of the token left at the wire: not sent
				}
				if p == notify.HookAfterToken && afterNotSent.Load() == 0 {
					if st := e.auth(t, id); st.notSent == 1 {
						if st.receiverUnknown {
							afterNotSent.Store(1)
						} else {
							afterNotSent.Store(2)
						}
					}
				}
				return true
			}})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			st := e.auth(t, id)
			if st.status != "delivered" || st.lost != 1 || st.notSent != 1 || st.tokenAttempts != 5 || st.receiverUnknown {
				t.Errorf("job %+v, want delivered with lost_resends 1, not_sent_attempts 1, 5 token retries and the flag cleared", st)
			}
			if afterNotSent.Load() != 1 {
				t.Errorf("receiver_unknown after the not_sent mark: state %d, want still true", afterNotSent.Load())
			}
			rows := e.rows(t, id)
			if len(rows) != 3 || rows[0].status != "unknown" || rows[1].class != "not_sent" || rows[2].status != "delivered" {
				t.Errorf("rows %+v, want unknown, not_sent, delivered", rows)
			}
		})
	}
}

// TestTokenCrashBoundaries (ADR-0085 §2): a worker stopped during a token request, or after its
// result and before its outcome is written, leaves nothing; the reclaim requests again and
// delivers. A result whose claim another worker took over writes nothing.
func TestTokenCrashBoundaries(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			e.oauthTokens(t)
			rc := newTLSReceiver(t, nil, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
			for _, kind := range []string{"notification", "test"} {
				// (a) Mid-request: the endpoint holds the first request until the worker is gone.
				hold := make(chan struct{})
				var once sync.Once
				epA := newTokenEP(t, func(w http.ResponseWriter, r *http.Request) {
					select {
					case <-hold:
					case <-r.Context().Done():
					}
					refused(503, "down")(w, r)
				}, granted(3600))
				a, _ := notifytest.Enqueue(t, e.db, e.org, e.oauthCP(t, rc, epA, 1), notifytest.Job{Notification: notifytest.Fixture(1), Kind: kind,
					MaxAttempts: 1, Lifetime: 5 * time.Minute})
				wa := e.start(t, wopts{workers: 1})
				waitFor(t, claimWait, "the token request", func() bool { return epA.count() == 1 })
				wa.kill()
				wa.stop()
				once.Do(func() { close(hold) })
				if st := e.auth(t, a); st.tokenAttempts != 0 || len(e.rows(t, a)) != 0 || st.status != "pending" {
					t.Errorf("%s (a) after the stop: %+v, want pending with nothing written", kind, st)
				}
				e.expireClaim(t, a)
				e.park(t, a) // not reclaimed until (b) is set up
				// (b) After a 503 result, before its outcome is written.
				epB := newTokenEP(t, refused(503, "down"), granted(3600))
				b, _ := notifytest.Enqueue(t, e.db, e.org, e.oauthCP(t, rc, epB, 1), notifytest.Job{Notification: notifytest.Fixture(1), Kind: kind,
					MaxAttempts: 1, Lifetime: 5 * time.Minute})
				// The worker is published before its claims can reach the hook (no data race).
				var wb atomic.Pointer[running]
				ready := make(chan struct{})
				wb.Store(e.start(t, wopts{workers: 1, at: killAt(notify.HookAfterToken, 1, func() { <-ready; wb.Load().kill() })}))
				close(ready)
				waitFor(t, claimWait, "the token result", func() bool { return epB.count() == 1 })
				wb.Load().stop()
				if st := e.auth(t, b); st.tokenAttempts != 0 || len(e.rows(t, b)) != 0 || st.status != "pending" {
					t.Errorf("%s (b) after the crash: %+v, want pending with nothing written", kind, st)
				}
				e.expireClaim(t, b)
				e.unpark(t, a)
				w := e.start(t, wopts{})
				waitFor(t, claimWait, "both reclaims to finish", func() bool { return e.done(t, a)() && e.done(t, b)() })
				w.stop()
				for _, x := range []struct {
					id uuid.UUID
					ep *tokenEP
				}{{a, epA}, {b, epB}} {
					if st := e.auth(t, x.id); st.status != "delivered" || st.tokenAttempts != 0 || x.ep.count() != 2 {
						t.Errorf("%s: %+v after %d token requests, want delivered on the reclaim's request", kind, st, x.ep.count())
					}
				}
			}
			// (c) A worker paused after a 503 result until another worker delivered: its late
			// TokenRetry writes nothing.
			epC := newTokenEP(t, refused(503, "down"), granted(3600))
			id, _ := notifytest.Enqueue(t, e.db, e.org, e.oauthCP(t, rc, epC, 1), notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 3})
			release := make(chan struct{})
			var paused atomic.Bool
			lateRows := make(chan int64, 1)
			e.start(t, wopts{workers: 1,
				at: func(p notify.HookPoint, info *notify.HookInfo) bool {
					if p == notify.HookAfterToken && info.Job == id && paused.CompareAndSwap(false, true) {
						<-release
					}
					return true
				},
				finalised: func(info *notify.HookInfo, rows int64) {
					if info.Job == id && paused.Load() {
						select {
						case lateRows <- rows:
						default:
						}
					}
				}})
			waitFor(t, claimWait, "the paused result", func() bool { return paused.Load() })
			e.expireClaim(t, id)
			b := e.start(t, wopts{})
			waitFor(t, claimWait, "the other worker's delivery", e.done(t, id))
			b.stop()
			close(release)
			select {
			case n := <-lateRows:
				if n != 0 {
					t.Errorf("the late result wrote %d rows, want 0", n)
				}
			case <-time.After(30 * time.Second):
				t.Error("the late result was never written")
			}
			if st := e.auth(t, id); st.status != "delivered" || st.tokenAttempts != 0 {
				t.Errorf("job %+v, want delivered with no token failure recorded", st)
			}
		})
	}
}

// TestNotSent (ADR-0085 §4): a token with less than the wire margin left at the send is not sent;
// the attempt row is not_sent, outside max_attempts and lost_resends, and the next attempt
// requests a new token.
func TestNotSent(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			clk := e.oauthTokens(t)
			rc := newTLSReceiver(t, nil, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
			ep1, ep3 := newTokenEP(t, granted(41)), newTokenEP(t, granted(41))
			one, _ := notifytest.Enqueue(t, e.db, e.org, e.oauthCP(t, rc, ep1, 0), notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 1})
			three, _ := notifytest.Enqueue(t, e.db, e.org, e.oauthCP(t, rc, ep3, 0), notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 1})
			var mu sync.Mutex
			left := map[uuid.UUID]int{one: 1, three: 3}
			e.start(t, wopts{workers: 1, at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p != notify.HookInMark || info == nil {
					return true
				}
				mu.Lock()
				defer mu.Unlock()
				if left[info.Job] > 0 {
					left[info.Job]--
					clk.Add(32 * time.Second) // 41 − 32 = 9 s left at the wire
				}
				return true
			}})
			waitFor(t, claimWait, "both jobs to finish", func() bool { return e.done(t, one)() && e.done(t, three)() })
			st, rows := e.auth(t, one), e.rows(t, one)
			if st.status != "delivered" || st.notSent != 1 || st.lost != 0 || ep1.count() != 2 || len(rows) != 2 ||
				rows[0].class != "not_sent" || rows[0].code != "NULL" || rows[1].status != "delivered" {
				t.Errorf("one delay: %+v, %d token requests, rows %+v; want a not_sent row, a new token and delivered", st, ep1.count(), rows)
			}
			st, rows = e.auth(t, three), e.rows(t, three)
			if st.status != "delivered" || st.notSent != 3 || len(rows) != 4 || rows[3].status != "delivered" {
				t.Errorf("three delays: %+v, rows %+v; want 3 not_sent rows, then delivered", st, rows)
			}
			for _, r := range rows[:min(3, len(rows))] {
				if r.class != "not_sent" || r.status == "failed" {
					t.Errorf("row %+v, want not_sent and never failed", r)
				}
			}
			if rc.count() != 2 {
				t.Errorf("%d receiver requests, want 2 (one per delivery)", rc.count())
			}
		})
	}
}

// TestTokenMarginAtMark (#602 code review r1 #4): a token that had the acquire margin when it was
// obtained but not at the receiver mark (a delay in between) is never marked or sent: no attempt
// row; the job records token_expired and the next claim requests a new token and delivers.
func TestTokenMarginAtMark(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			clk := e.oauthTokens(t)
			rc := newTLSReceiver(t, nil, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
			ep := newTokenEP(t, granted(60)) // usable for 30 s after the request: refresh at start + 30 s
			id, _ := notifytest.Enqueue(t, e.db, e.org, e.oauthCP(t, rc, ep, 2), notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 3})
			var delayed atomic.Bool
			e.start(t, wopts{workers: 1, at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p == notify.HookBeforeMark && info.Job == id && delayed.CompareAndSwap(false, true) {
					clk.Add(35 * time.Second) // 25 s of the token left at the mark: under the acquire margin
				}
				return true
			}})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			st, rows := e.auth(t, id), e.rows(t, id)
			if st.status != "delivered" || st.tokenAttempts != 1 || st.tokenReason != "token_expired" || st.attempt != 1 || len(rows) != 1 ||
				rows[0].status != "delivered" || ep.count() != 2 || rc.count() != 1 {
				t.Errorf("job %+v rows %+v, %d token and %d receiver requests; want one token_expired failure without a mark, then delivered",
					st, rows, ep.count(), rc.count())
			}
		})
	}
}

// TestTokenMarginAfterRowLock (#602 code review r2 #1): the margin is checked under the job-row
// lock the mark takes. Another transaction holds the job row while the token falls under 30 s;
// once it is released, nothing is marked or sent, and the job records token_expired (retryable),
// then delivers on a new token.
func TestTokenMarginAfterRowLock(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			clk := e.oauthTokens(t)
			rc := newTLSReceiver(t, nil, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
			ep := newTokenEP(t, granted(60)) // 60 s: usable from the request for 30 s
			id, _ := notifytest.Enqueue(t, e.db, e.org, e.oauthCP(t, rc, ep, 2), notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 3})
			var held atomic.Bool
			released := make(chan struct{})
			var sendsBeforeRelease atomic.Int64
			e.start(t, wopts{workers: 1, at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p != notify.HookBeforeMark || info.Job != id || !held.CompareAndSwap(false, true) {
					return true
				}
				// Another transaction holds the job row; the mark transaction waits for it.
				commit := storetest.InTx(t, e.tdb.SuperURL, "SELECT 1 FROM delivery_jobs WHERE id = $1 FOR UPDATE", id)
				go func() {
					defer close(released)
					waitFor(t, claimWait, "the mark to wait for the row lock", func() bool {
						return storetest.QueryInt(t, e.tdb.SuperURL, `SELECT count(*) FROM pg_stat_activity
							WHERE datname = current_database() AND wait_event_type = 'Lock'`) > 0
					})
					clk.Add(35 * time.Second) // 25 s left once the lock is granted
					sendsBeforeRelease.Store(int64(rc.count()))
					commit()
				}()
				return true
			}})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			<-released
			st, rows := e.auth(t, id), e.rows(t, id)
			if sendsBeforeRelease.Load() != 0 || st.status != "delivered" || st.tokenAttempts != 1 || st.tokenReason != "token_expired" ||
				st.attempt != 1 || len(rows) != 1 || rows[0].status != "delivered" || ep.count() != 2 || rc.count() != 1 {
				t.Errorf("job %+v rows %+v, %d token and %d receiver requests; want token_expired without a mark under the lock, then delivered",
					st, rows, ep.count(), rc.count())
			}
		})
	}
}
