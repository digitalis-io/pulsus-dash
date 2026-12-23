//go:build itest

package notify_test

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/push"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webpush/webpushtest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The push integration's itests (#662): the worker sends #630's push output in a PDP1 envelope,
// encrypted for the subscription and authorised by the organisation's VAPID key; a 404 or 410
// records the endpoint version gone, and later notification jobs on it fail unsent.

const pushLink = "https://dash.example.test/a/high-latency/0000000000000001/hjamc.hjap9"

// pushSub is a browser subscription: its key pair and auth secret.
type pushSub struct {
	ua   *ecdh.PrivateKey
	auth []byte
}

func newPushSub(t *testing.T) pushSub {
	t.Helper()
	ua, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	_, _ = rand.Read(auth)
	return pushSub{ua: ua, auth: auth}
}

// seedPush seeds a contact point with one push integration to endpoint.
func (e *env) seedPush(t *testing.T, endpoint string, s pushSub) uuid.UUID {
	t.Helper()
	return notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Name: "Phone", Retries: 5,
		Hook: notifytest.Hook{Kind: "push", URL: endpoint, P256DH: base64.RawURLEncoding.EncodeToString(s.ua.PublicKey().Bytes()),
			Auth: base64.RawURLEncoding.EncodeToString(s.auth)}})
}

// pushFixture is a firing notification of rule high-latency at SEV2, started at 00:00 on
// 2026-01-01.
func pushFixture() notify.Notification {
	n := notifytest.Fixture(1)
	n.Alerts[0].Labels["pulsus_rule_uid"] = "high-latency"
	n.Alerts[0].Labels["severity"] = "SEV2"
	n.Alerts[0].StartsAt = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	return n
}

// enqueuePush enqueues a push job (30 s timeout, so a held request does not time out).
func (e *env) enqueuePush(t *testing.T, cp uuid.UUID, n notify.Notification, kind string) (uuid.UUID, [32]byte) {
	t.Helper()
	return notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, IntegrationKind: "push", Kind: kind, TimeoutMs: 30000})
}

// pushTopic is the Topic of a job's attempts, computed here independently (§3.4).
func pushTopic(k [32]byte) string {
	h := sha256.Sum256(append([]byte("pulsus-push-topic\x00"), k[:]...))
	return base64.RawURLEncoding.EncodeToString(h[:24])
}

// open decrypts a pushed body and decodes its envelope.
func (s pushSub) open(t *testing.T, body []byte) ([]byte, push.Envelope) {
	t.Helper()
	plain, err := webpushtest.Decrypt(s.ua, s.auth, body)
	if err != nil {
		t.Fatalf("decrypt: %v", err)
	}
	env, err := push.DecodeEnvelope(plain)
	if err != nil {
		t.Fatalf("envelope: %v", err)
	}
	return plain, env
}

// pushState is the contact point's push_subscription_state row as text (found false: none).
type pushState struct {
	found              bool
	state, status, ref string
	rotated, seq, job  string
}

func (e *env) pushState(t *testing.T, cp uuid.UUID) pushState {
	t.Helper()
	r := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT state, status::text, endpoint_ref::text, endpoint_rotated_at::text, send_seq::text, job_id::text
		FROM push_subscription_state WHERE contact_point_id = $1`, cp)
	if len(r) == 0 {
		return pushState{}
	}
	return pushState{found: true, state: r[0][0], status: r[0][1], ref: r[0][2], rotated: r[0][3], seq: r[0][4], job: r[0][5]}
}

// endpointVersion is the endpoint secret's ref and rotated_at, as text.
func (e *env) endpointVersion(t *testing.T, cp uuid.UUID) (string, string) {
	t.Helper()
	r := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT id::text, rotated_at::text FROM secrets
		WHERE owner_table = 'contact_points' AND owner_id = $1 AND field = 'hook.endpoint'`, cp)
	if len(r) != 1 {
		t.Fatalf("endpoint secret rows: %d", len(r))
	}
	return r[0][0], r[0][1]
}

// goneFor reports whether the state is gone for the endpoint's current version.
func (e *env) goneFor(t *testing.T, cp uuid.UUID) bool {
	t.Helper()
	s := e.pushState(t, cp)
	ref, rot := e.endpointVersion(t, cp)
	return s.found && s.state == "gone" && s.ref == ref && s.rotated == rot
}

// verifyJWT checks a VAPID Authorization header against the 65-byte public key.
func verifyJWT(t *testing.T, h string, pub []byte) {
	t.Helper()
	rest, ok := strings.CutPrefix(h, "vapid t=")
	jwt, k, ok2 := strings.Cut(rest, ", k=")
	if !ok || !ok2 || k != base64.RawURLEncoding.EncodeToString(pub) {
		t.Fatalf("Authorization %q, want k of the organisation's key", h)
	}
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		t.Fatalf("jwt %q", jwt)
	}
	key, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), pub)
	if err != nil {
		t.Fatal(err)
	}
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
	d := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if len(sig) != 64 || !ecdsa.Verify(key, d[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Error("the VAPID JWT does not verify")
	}
}

// noPolicy changes nothing.
type noPolicy struct{}

func (noPolicy) Apply(_, v string) (string, error) { return v, nil }

// TestPushDelivery (itest:push-delivery, acceptance 1, ALR-055, T16-016): one request whose body
// decrypts to an envelope carrying #630's push for the same input and its link, with the job's
// Topic, Urgency high for SEV2, the default TTL and a VAPID JWT of the organisation's key; one
// delivered row whose payload hash is that of the stored body and of the plaintext.
func TestPushDelivery(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusCreated))
			sub := newPushSub(t)
			cp := e.seedPush(t, rc.URL+"/wpush/v2/abc", sub)
			now := time.Date(2026, 1, 1, 0, 30, 0, 0, time.UTC)
			e.start(t, wopts{now: func() time.Time { return now }})
			n := pushFixture()
			id, key := e.enqueuePush(t, cp, n, "")
			waitFor(t, 30*time.Second, "the push job", e.done(t, id))
			reqs := rc.all()
			if len(reqs) != 1 {
				t.Fatalf("%d requests, want 1 (job %+v)", len(reqs), e.job(t, id))
			}
			want, err := templates.New().Render(context.Background(), model.RenderInput{Kind: "push", N: &n, Receiver: "Phone",
				ExternalURL: "https://dash.example.test", PushBase: "https://dash.example.test", At: now}, noPolicy{})
			if err != nil || want.Push == "" {
				t.Fatalf("reference render: %q %v", want.Push, err)
			}
			plain, env := sub.open(t, reqs[0].body)
			if env.Body != want.Push || env.URL != pushLink || !strings.HasSuffix(env.Body, " "+pushLink) || env.Sev != 2 || env.Flags != 0 {
				t.Errorf("envelope %+v, want body %q", env, want.Push)
			}
			h := reqs[0].header
			if h.Get("Topic") != pushTopic(key) || h.Get("Urgency") != "high" || h.Get("TTL") != "14400" || h.Get("Content-Encoding") != "aes128gcm" {
				t.Errorf("headers %v", h)
			}
			pub, err := push.PublicKey(itestCtx(t), e.db, e.sec, e.org)
			if err != nil {
				t.Fatal(err)
			}
			verifyJWT(t, h.Get("Authorization"), pub)
			rows := e.rows(t, id)
			stored := sha256.Sum256(e.job(t, id).body)
			sent := sha256.Sum256(plain)
			if len(rows) != 1 || rows[0].status != "delivered" || rows[0].code != "201" || rows[0].hash != hex.EncodeToString(stored[:]) || stored != sent {
				t.Errorf("rows %+v, want one delivered with the hash of the stored body and the plaintext", rows)
			}
			if s := e.pushState(t, cp); s.state != "ok" || s.status != "201" {
				t.Errorf("state %+v, want ok 201", s)
			}
		})
	}
}

// switchable answers every request with the current code.
type switchable struct {
	mu   sync.Mutex
	code int
}

func (s *switchable) set(code int) {
	s.mu.Lock()
	s.code = code
	s.mu.Unlock()
}

func (s *switchable) answer(_ int, w http.ResponseWriter, _ *http.Request) {
	s.mu.Lock()
	c := s.code
	s.mu.Unlock()
	w.WriteHeader(c)
}

// TestPushGone (itest:push-gone, acceptance 2, T16-014): (a) a 410 fails the job after one
// request, unretried, and records gone for the endpoint's version; (b) the next notification job
// fails "push subscription gone" unsent, without an attempt row; (c) a test job is sent anyway and
// records ok; (d) after another 410, a replaced endpoint is sent to; (e) a 404 is gone too.
func TestPushGone(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			sw := &switchable{code: http.StatusGone}
			rc := newReceiver(t, sw.answer)
			sub := newPushSub(t)
			cp := e.seedPush(t, rc.URL+"/wpush/v2/abc", sub)
			e.start(t, wopts{})
			// (a)
			id, _ := e.enqueuePush(t, cp, pushFixture(), "")
			waitFor(t, 30*time.Second, "job a", e.done(t, id))
			if rc.count() != 1 {
				t.Fatalf("(a) %d requests, want 1", rc.count())
			}
			if j, rows := e.job(t, id), e.rows(t, id); j.status != "failed" || len(rows) != 1 || rows[0].status != "failed" || rows[0].code != "410" {
				t.Errorf("(a) job %+v rows %+v", j, rows)
			}
			if !e.goneFor(t, cp) {
				t.Errorf("(a) state %+v, want gone for the current version", e.pushState(t, cp))
			}
			// (b)
			id, _ = e.enqueuePush(t, cp, pushFixture(), "")
			waitFor(t, 30*time.Second, "job b", e.done(t, id))
			if j := e.job(t, id); j.status != "failed" || j.lastErr != "push subscription gone" || rc.count() != 1 || len(e.rows(t, id)) != 0 {
				t.Errorf("(b) job %+v, %d requests, rows %+v", j, rc.count(), e.rows(t, id))
			}
			// The contact point says that the subscription ended, not that the server failed (#765 review r2 #1).
			uid := storetest.QueryString(t, e.tdb.SuperURL, "SELECT uid FROM contact_points WHERE id = $1", cp)
			if got := e.lastHour(t, uid); !strings.HasSuffix(got, " week 0/2 not_sent/subscription_gone") {
				t.Errorf("(b) the contact point: %s, want not_sent/subscription_gone", got)
			}
			// (c)
			sw.set(http.StatusCreated)
			id, _ = e.enqueuePush(t, cp, pushFixture(), "test")
			waitFor(t, 30*time.Second, "job c", e.done(t, id))
			if j := e.job(t, id); j.status != "delivered" || rc.count() != 2 {
				t.Errorf("(c) job %+v, %d requests", j, rc.count())
			}
			if s := e.pushState(t, cp); s.state != "ok" {
				t.Errorf("(c) state %+v, want ok", s)
			}
			// (d)
			sw.set(http.StatusGone)
			id, _ = e.enqueuePush(t, cp, pushFixture(), "")
			waitFor(t, 30*time.Second, "job d1", e.done(t, id))
			if !e.goneFor(t, cp) {
				t.Fatalf("(d) state %+v, want gone", e.pushState(t, cp))
			}
			notifytest.ReplaceSecret(t, e.db, e.sec, e.org, cp, "hook.endpoint", rc.URL+"/wpush/v2/def")
			sw.set(http.StatusCreated)
			id, _ = e.enqueuePush(t, cp, pushFixture(), "")
			waitFor(t, 30*time.Second, "job d2", e.done(t, id))
			if j := e.job(t, id); j.status != "delivered" || rc.count() != 4 || rc.all()[3].path != "/wpush/v2/def" {
				t.Errorf("(d) job %+v, %d requests", j, rc.count())
			}
			// (e)
			sw.set(http.StatusNotFound)
			id, _ = e.enqueuePush(t, cp, pushFixture(), "")
			waitFor(t, 30*time.Second, "job e", e.done(t, id))
			rows := e.rows(t, id)
			if j := e.job(t, id); j.status != "failed" || rc.count() != 5 || len(rows) != 1 || rows[0].code != "404" {
				t.Errorf("(e) job %+v, %d requests, rows %+v", j, rc.count(), rows)
			}
			if s := e.pushState(t, cp); !e.goneFor(t, cp) || s.status != "404" {
				t.Errorf("(e) state %+v, want gone 404", s)
			}
		})
	}
}

// heldReceiver holds request i until its code is released (release(i, code)); arrivals counts
// the requests that came in.
type heldReceiver struct {
	*receiver
	codes [64]chan int
}

func newHeldReceiver(t *testing.T) *heldReceiver {
	t.Helper()
	h := &heldReceiver{}
	for i := range h.codes {
		h.codes[i] = make(chan int, 1)
	}
	h.receiver = newReceiver(t, func(i int, w http.ResponseWriter, r *http.Request) {
		select {
		case c := <-h.codes[i]:
			w.WriteHeader(c)
		case <-r.Context().Done():
		case <-time.After(25 * time.Second):
			w.WriteHeader(http.StatusInternalServerError)
		}
	})
	return h
}

func (h *heldReceiver) release(i, code int) { h.codes[i] <- code }

// waitArrivals waits for n requests.
func (h *heldReceiver) waitArrivals(t *testing.T, n int) {
	t.Helper()
	waitFor(t, 30*time.Second, "requests", func() bool { return h.count() >= n })
}

// parker parks the mark transaction of the next job to reach HookBeforeSeq after arm, until
// resume is closed.
type parker struct {
	mu     sync.Mutex
	armed  bool
	job    uuid.UUID
	parked chan struct{}
	resume chan struct{}
}

func (p *parker) arm() {
	p.mu.Lock()
	p.armed, p.job, p.parked, p.resume = true, uuid.Nil, make(chan struct{}), make(chan struct{})
	p.mu.Unlock()
}

func (p *parker) at(pt notify.HookPoint, info *notify.HookInfo) bool {
	if pt != notify.HookBeforeSeq {
		return true
	}
	p.mu.Lock()
	if !p.armed {
		p.mu.Unlock()
		return true
	}
	p.armed, p.job = false, info.Job
	parked, resume := p.parked, p.resume
	p.mu.Unlock()
	close(parked)
	<-resume
	return true
}

// TestPushGoneRaces (itest:push-gone-races, review r1 #1, r2 #1 and #2): outcomes apply only to
// the endpoint version the attempt used, and within a version by the send sequence taken at the
// mark, not by when the transaction began or the answer arrived.
func TestPushGoneRaces(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			p := &parker{}
			e.start(t, wopts{workers: 2, at: p.at})
			sub := newPushSub(t)
			wait := func(id uuid.UUID, what string) { waitFor(t, 40*time.Second, what, e.done(t, id)) }
			status := func(id uuid.UUID) string { return e.job(t, id).status }

			t.Run("a stale version", func(t *testing.T) {
				h := newHeldReceiver(t)
				cp := e.seedPush(t, h.URL+"/a", sub)
				j1, _ := e.enqueuePush(t, cp, pushFixture(), "")
				h.waitArrivals(t, 1)
				notifytest.ReplaceSecret(t, e.db, e.sec, e.org, cp, "hook.endpoint", h.URL+"/a2")
				h.release(0, http.StatusGone)
				wait(j1, "job 1")
				if e.goneFor(t, cp) {
					t.Errorf("gone recorded for the new version: %+v", e.pushState(t, cp))
				}
				h.release(1, http.StatusCreated)
				j2, _ := e.enqueuePush(t, cp, pushFixture(), "")
				wait(j2, "job 2")
				if status(j2) != "delivered" {
					t.Errorf("job 2 %s, want delivered", status(j2))
				}
			})
			t.Run("b later gone wins", func(t *testing.T) {
				h := newHeldReceiver(t)
				cp := e.seedPush(t, h.URL+"/b", sub)
				j1, _ := e.enqueuePush(t, cp, pushFixture(), "")
				h.waitArrivals(t, 1)
				j2, _ := e.enqueuePush(t, cp, pushFixture(), "")
				h.waitArrivals(t, 2)
				h.release(1, http.StatusGone)
				wait(j2, "job 2")
				h.release(0, http.StatusCreated)
				wait(j1, "job 1")
				if !e.goneFor(t, cp) {
					t.Errorf("state %+v, want gone kept", e.pushState(t, cp))
				}
				j3, _ := e.enqueuePush(t, cp, pushFixture(), "")
				wait(j3, "job 3")
				if j := e.job(t, j3); j.status != "failed" || j.lastErr != "push subscription gone" || h.count() != 2 {
					t.Errorf("job 3 %+v, %d requests", j, h.count())
				}
			})
			t.Run("c later ok wins", func(t *testing.T) {
				h := newHeldReceiver(t)
				cp := e.seedPush(t, h.URL+"/c", sub)
				j1, _ := e.enqueuePush(t, cp, pushFixture(), "")
				h.waitArrivals(t, 1)
				j2, _ := e.enqueuePush(t, cp, pushFixture(), "")
				h.waitArrivals(t, 2)
				h.release(1, http.StatusCreated)
				wait(j2, "job 2")
				h.release(0, http.StatusGone)
				wait(j1, "job 1")
				if s := e.pushState(t, cp); s.state != "ok" {
					t.Errorf("state %+v, want ok kept", s)
				}
				h.release(2, http.StatusCreated)
				j3, _ := e.enqueuePush(t, cp, pushFixture(), "")
				wait(j3, "job 3")
				if status(j3) != "delivered" {
					t.Errorf("job 3 %s, want delivered", status(j3))
				}
			})
			// parkedFirst: job 1's mark transaction begins first and parks before its sequence; job 2
			// marks and sends (request 0, held); job 1 then marks and sends (request 1).
			parkedFirst := func(t *testing.T, h *heldReceiver, cp uuid.UUID) (uuid.UUID, uuid.UUID) {
				p.arm()
				j1, _ := e.enqueuePush(t, cp, pushFixture(), "")
				select {
				case <-p.parked:
				case <-time.After(30 * time.Second):
					close(p.resume)
					t.Fatal("job 1 did not park")
				}
				if p.job != j1 {
					t.Fatalf("parked job %v, want %v", p.job, j1)
				}
				j2, _ := e.enqueuePush(t, cp, pushFixture(), "")
				h.waitArrivals(t, 1)
				close(p.resume)
				h.waitArrivals(t, 2)
				return j1, j2
			}
			seqAt := func(id uuid.UUID) (int64, float64) {
				r := storetest.QueryRows(t, e.tdb.SuperURL, "SELECT send_seq::text, extract(epoch from at)::text FROM notification_deliveries WHERE job_id = $1 AND attempt = 1", id)
				if len(r) != 1 {
					t.Fatalf("attempt rows of %v: %d", id, len(r))
				}
				s, _ := strconv.ParseInt(r[0][0], 10, 64)
				at, _ := strconv.ParseFloat(r[0][1], 64)
				return s, at
			}
			t.Run("d sequence over start", func(t *testing.T) {
				h := newHeldReceiver(t)
				cp := e.seedPush(t, h.URL+"/d", sub)
				j1, j2 := parkedFirst(t, h, cp)
				h.release(1, http.StatusGone)
				wait(j1, "job 1")
				h.release(0, http.StatusCreated)
				wait(j2, "job 2")
				s1, at1 := seqAt(j1)
				s2, at2 := seqAt(j2)
				if s1 <= s2 || at1 > at2 {
					t.Errorf("job 1 seq %d at %f, job 2 seq %d at %f: want job 1's seq larger, its at no later", s1, at1, s2, at2)
				}
				if !e.goneFor(t, cp) {
					t.Errorf("state %+v, want gone", e.pushState(t, cp))
				}
				j4, _ := e.enqueuePush(t, cp, pushFixture(), "")
				wait(j4, "job 4")
				if j := e.job(t, j4); j.status != "failed" || j.lastErr != "push subscription gone" {
					t.Errorf("job 4 %+v, want failed unsent", j)
				}
			})
			t.Run("e sequence over start, mirrored", func(t *testing.T) {
				h := newHeldReceiver(t)
				cp := e.seedPush(t, h.URL+"/e", sub)
				j1, j2 := parkedFirst(t, h, cp)
				h.release(1, http.StatusCreated)
				wait(j1, "job 1")
				h.release(0, http.StatusGone)
				wait(j2, "job 2")
				if s := e.pushState(t, cp); s.state != "ok" {
					t.Errorf("state %+v, want ok", s)
				}
				h.release(2, http.StatusCreated)
				j4, _ := e.enqueuePush(t, cp, pushFixture(), "")
				wait(j4, "job 4")
				if status(j4) != "delivered" {
					t.Errorf("job 4 %s, want delivered", status(j4))
				}
			})
			t.Run("f version by equality", func(t *testing.T) {
				h := newHeldReceiver(t)
				cp := e.seedPush(t, h.URL+"/f", sub)
				h.release(0, http.StatusCreated)
				j0, _ := e.enqueuePush(t, cp, pushFixture(), "")
				wait(j0, "job 0")
				if s := e.pushState(t, cp); s.state != "ok" {
					t.Fatalf("state %+v, want ok", s)
				}
				_, oldRot := e.endpointVersion(t, cp)
				notifytest.ReplaceSecret(t, e.db, e.sec, e.org, cp, "hook.endpoint", h.URL+"/f2")
				// The store's clock an hour behind: the new version's rotated_at is earlier than the old.
				storetest.Exec(t, e.tdb.SuperURL, `UPDATE secrets SET rotated_at = $2::timestamptz - interval '1 hour'
					WHERE owner_table = 'contact_points' AND owner_id = $1 AND field = 'hook.endpoint'`, cp, oldRot)
				h.release(1, http.StatusGone)
				j5, _ := e.enqueuePush(t, cp, pushFixture(), "")
				wait(j5, "job 5")
				if !e.goneFor(t, cp) {
					t.Errorf("state %+v, want gone for the new version", e.pushState(t, cp))
				}
				j6, _ := e.enqueuePush(t, cp, pushFixture(), "")
				wait(j6, "job 6")
				if j := e.job(t, j6); j.status != "failed" || j.lastErr != "push subscription gone" || h.count() != 2 {
					t.Errorf("job 6 %+v, %d requests", j, h.count())
				}
			})
		})
	}
}

// TestPushTopicPerJob (itest:push-topic, review r1 #2): one group's firing, re-notification and
// resolution are three jobs with three topics, so a push service holding messages for an offline
// device (the latest payload per Topic, RFC 8030 §5.4) keeps all three; a job's retry (its first
// request answered 503) shares its topic; the three envelopes share one tag.
func TestPushTopicPerJob(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, codes(http.StatusServiceUnavailable, http.StatusCreated))
			sub := newPushSub(t)
			cp := e.seedPush(t, rc.URL+"/wpush/v2/abc", sub)
			e.start(t, wopts{})
			fire := pushFixture()
			again := pushFixture()
			again.Reason = "repeat"
			res := pushFixture()
			res.Status = "resolved"
			end := res.Alerts[0].StartsAt.Add(10 * time.Minute)
			res.Alerts[0].Status, res.Alerts[0].EndsAt = "resolved", &end
			var ids []uuid.UUID
			for i, n := range []notify.Notification{fire, again, res} {
				id, _ := e.enqueuePush(t, cp, n, "")
				waitFor(t, 30*time.Second, "push job", e.done(t, id))
				if j := e.job(t, id); j.status != "delivered" {
					t.Fatalf("job %d: %+v", i, j)
				}
				ids = append(ids, id)
			}
			reqs := rc.all()
			if len(reqs) != 4 {
				t.Fatalf("%d requests, want 4 (job 1 twice)", len(reqs))
			}
			if reqs[0].header.Get("Topic") != reqs[1].header.Get("Topic") {
				t.Error("job 1's attempts have different topics")
			}
			// The latest payload per topic, as the push service keeps it (request 0 was refused).
			held := map[string][]byte{}
			for _, r := range reqs[1:] {
				held[r.header.Get("Topic")] = r.body
			}
			if len(held) != 3 {
				t.Fatalf("%d topics held, want 3", len(held))
			}
			tags := map[string]bool{}
			for i, id := range ids {
				body, ok := held[reqs[i+1].header.Get("Topic")]
				if !ok {
					t.Fatalf("job %d's payload not held", i)
				}
				plain, env := sub.open(t, body)
				if string(plain) != string(e.job(t, id).body) {
					t.Errorf("job %d: held payload is not its body", i)
				}
				tags[env.Tag] = true
			}
			if len(tags) != 1 {
				t.Errorf("tags %v, want one", tags)
			}
		})
	}
}

// TestPushHostRepair (#633 §4.6 with #662): with host limits configured, a push integration whose
// destination host was never recorded is repaired from its endpoint secret (notify.HostKey), not
// failed, and the host row is written at the contact point's version.
func TestPushHostRepair(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusCreated))
			cp := e.seedPush(t, rc.URL+"/wpush/v2/abc", newPushSub(t))
			e.start(t, wopts{hostLimits: map[string]notify.RateLimit{"push.example.test": {Count: 100, Interval: time.Minute}}})
			id, _ := e.enqueuePush(t, cp, pushFixture(), "")
			waitFor(t, 30*time.Second, "the push job", e.done(t, id))
			if j := e.job(t, id); j.status != "delivered" || rc.count() != 1 {
				t.Fatalf("job %+v, %d requests", j, rc.count())
			}
			want := notify.URLHost(rc.URL)
			if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT host FROM notify_integration_hosts WHERE contact_point_id = $1", cp); got != want {
				t.Errorf("host row %q, want %q", got, want)
			}
		})
	}
}

// TestPushDigestTags (#662 code review r1 #1): a push digest sends its first member alone, under
// that member's own group id: digests whose first members are of different alert groups carry
// distinct tags, and a later ordinary push for the same group carries the same tag as its digest
// push.
func TestPushDigestTags(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusCreated))
			sub := newPushSub(t)
			cp := e.seedPush(t, rc.URL+"/wpush/v2/abc", sub)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_activation SET state = 'active', since = now()")
			member := func(group string) notify.Notification {
				n := pushFixture()
				n.GroupKey = group
				n.Alerts[0].StartsAt = time.Now().UTC().Add(-time.Minute).Truncate(time.Millisecond)
				n.PauseCheckRules = &[]uuid.UUID{n.Alerts[0].RuleID}
				return n
			}
			e.start(t, wopts{})
			tagOf := func(i int) string {
				reqs := rc.all()
				_, env := sub.open(t, reqs[i].body)
				return env.Tag
			}
			for i, groups := range [][]string{{"group-a", "group-b"}, {"group-b", "group-a"}} {
				job, _ := e.digestJobOf(t, cp, "push", []notify.Notification{member(groups[0]), member(groups[1])})
				waitFor(t, 30*time.Second, "the digest push", e.done(t, job))
				if j := e.job(t, job); j.status != "delivered" || rc.count() != i+1 {
					t.Fatalf("digest %d: job %+v, %d requests", i, j, rc.count())
				}
			}
			if tagOf(0) == tagOf(1) {
				t.Errorf("the digests of groups a and b share the tag %s", tagOf(0))
			}
			id, _ := e.enqueuePush(t, cp, member("group-a"), "")
			waitFor(t, 30*time.Second, "the ordinary push", e.done(t, id))
			if rc.count() != 3 || tagOf(2) != tagOf(0) {
				t.Errorf("%d requests; group a's ordinary push tag %s, its digest push tag %s", rc.count(), tagOf(2), tagOf(0))
			}
		})
	}
}

// TestPushKeyReplaced (#603): once the VAPID key is replaced, the running process hands out the new
// public key at once, and it is the one that deliveries sign with.
func TestPushKeyReplaced(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusCreated))
			cp := e.seedPush(t, rc.URL+"/wpush/v2/abc", newPushSub(t))
			e.start(t, wopts{})
			publicKey := func() []byte {
				t.Helper()
				pub, err := push.PublicKey(itestCtx(t), e.db, e.sec, e.org)
				if err != nil {
					t.Fatal(err)
				}
				return pub
			}
			signedWith := func(what string, pub []byte) {
				t.Helper()
				n := rc.count()
				id, _ := e.enqueuePush(t, cp, pushFixture(), "")
				waitFor(t, 30*time.Second, what, e.done(t, id))
				reqs := rc.all()
				if len(reqs) != n+1 {
					t.Fatalf("%s: %d requests, want %d (job %+v)", what, len(reqs), n+1, e.job(t, id))
				}
				verifyJWT(t, reqs[n].header.Get("Authorization"), pub)
			}
			old := publicKey()
			if !bytes.Equal(publicKey(), old) {
				t.Error("two reads of one key differ")
			}
			signedWith("before", old)
			storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM secrets WHERE owner_table = 'orgs' AND field = $1", push.VAPIDField) // as recover does
			fresh := publicKey()
			if bytes.Equal(fresh, old) {
				t.Fatal("PublicKey still returns the deleted key")
			}
			signedWith("after", fresh)
		})
	}
}
