//go:build itest

package notify_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestDeliveryRetriesThenDelivers (itest:delivery-attempt-record): 500, 500, 200 is three
// attempt rows with one payload hash and one key; the job ends delivered (ALR-068, T16-016).
func TestDeliveryRetriesThenDelivers(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, codes(500, 500, 200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, key := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			rows := e.rows(t, id)
			if len(rows) != 3 {
				t.Fatalf("%d rows, want 3: %+v", len(rows), rows)
			}
			for i, want := range []struct{ code, status string }{{"500", "retrying"}, {"500", "retrying"}, {"200", "delivered"}} {
				r := rows[i]
				if r.attempt != int64(i+1) || r.code != want.code || r.status != want.status || r.hash != rows[0].hash || r.hash == "NULL" {
					t.Errorf("row %d = %+v, want attempt %d code %s status %s and the first row's payload hash", i, r, i+1, want.code, want.status)
				}
			}
			if j := e.job(t, id); j.status != "delivered" || j.attempt != 3 {
				t.Errorf("job %+v, want delivered after 3 attempts", j)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notification_deliveries WHERE status = 'in_flight'"); n != 0 {
				t.Errorf("%d in_flight rows left, want 0", n)
			}
			if k := rc.keys(); len(k) != 1 || k[quotedKey(key)] != 3 {
				t.Errorf("keys %v, want the job key 3 times", k)
			}
		})
	}
}

// TestDeliveryMetrics: the 500, 500, 200 run counts two retrying and one delivered attempt;
// nothing is pending afterwards (ADR-0073 §11).
func TestDeliveryMetrics(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, codes(500, 500, 200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			w := e.start(t, wopts{statsEvery: 200 * time.Millisecond})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			const name = "dash_alerting_delivery_attempts_total"
			waitFor(t, 5*time.Second, "the counters", func() bool {
				return metric(t, w.reg, name, map[string]string{"outcome": "delivered"}) == 1
			})
			if r, d := metric(t, w.reg, name, map[string]string{"outcome": "retrying", "integration": "webhook"}), metric(t, w.reg, name, map[string]string{"outcome": "delivered", "integration": "webhook"}); r != 2 || d != 1 {
				t.Errorf("attempts retrying %v delivered %v, want 2 and 1", r, d)
			}
			time.Sleep(500 * time.Millisecond)
			if p := metric(t, w.reg, "dash_alerting_delivery_jobs_pending", nil); p != 0 {
				t.Errorf("pending %v, want 0", p)
			}
			mfs, _ := w.reg.Gather()
			names := map[string]bool{}
			for _, mf := range mfs {
				names[mf.GetName()] = true
			}
			for _, n := range []string{name, "dash_alerting_delivery_duration_seconds", "dash_alerting_delivery_jobs_pending",
				"dash_alerting_delivery_oldest_due_seconds", "dash_alerting_delivery_in_flight"} {
				if !names[n] {
					t.Errorf("metric %s is not registered", n)
				}
			}
		})
	}
}

// TestDeliveryPermanent400 and TestDeliveryExhausted (ALR-060, T16-014).
func TestDeliveryPermanent400(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(400))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			rows := e.rows(t, id)
			if len(rows) != 1 || rows[0].status != "failed" || rows[0].code != "400" || rows[0].class != "http_status" {
				t.Errorf("rows %+v, want one failed 400 http_status", rows)
			}
			if j := e.job(t, id); j.status != "failed" || j.lastErr != "send failed: receiver answered HTTP 400" {
				t.Errorf("job %+v, want failed", j)
			}
		})
	}
}

func TestDeliveryExhausted(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(503))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 2, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 3})
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			rows := e.rows(t, id)
			if len(rows) != 3 || rows[0].status != "retrying" || rows[1].status != "retrying" || rows[2].status != "failed" {
				t.Errorf("rows %+v, want retrying, retrying, failed", rows)
			}
			if j := e.job(t, id); j.status != "failed" {
				t.Errorf("job %+v, want failed", j)
			}
			if rc.count() != 3 {
				t.Errorf("%d requests, want 3", rc.count())
			}
		})
	}
}

// TestDeliveryRetryAfter: a 429's Retry-After is honoured; the row is rate_limited (T16-014).
func TestDeliveryRetryAfter(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				if i == 0 {
					w.Header().Set("Retry-After", "7")
					w.WriteHeader(http.StatusTooManyRequests)
					return
				}
				w.WriteHeader(http.StatusOK)
			})
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			reqs := rc.all()
			if len(reqs) != 2 {
				t.Fatalf("%d requests, want 2", len(reqs))
			}
			if gap := reqs[1].at.Sub(reqs[0].at); gap < 7*time.Second {
				t.Errorf("second request %v after the first, want ≥ 7s", gap)
			}
			if rows := e.rows(t, id); len(rows) != 2 || rows[0].status != "rate_limited" || rows[1].status != "delivered" {
				t.Errorf("rows %+v, want rate_limited then delivered", rows)
			}
		})
	}
}

// TestDeliveryRetryAfterLong: a Retry-After within the lifetime is honoured in full; one beyond
// it ends the job expired with a decision row (T16-014).
func TestDeliveryRetryAfterLong(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			for _, ra := range []string{"7200", "90000"} {
				rc := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
					w.Header().Set("Retry-After", ra)
					w.WriteHeader(http.StatusTooManyRequests)
				})
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
				w := e.start(t, wopts{})
				waitFor(t, 30*time.Second, "the first attempt's outcome", func() bool {
					rs := e.rows(t, id)
					return len(rs) >= 1 && rs[0].status != "in_flight"
				})
				waitFor(t, 10*time.Second, "the job's update", func() bool { j := e.job(t, id); return !j.claimed })
				w.stop()
				j := e.job(t, id)
				rows := e.rows(t, id)
				at1, _ := strconv.ParseFloat(rows[0].at, 64)
				if ra == "7200" {
					if j.status != "pending" || j.due-at1 < 7200 {
						t.Errorf("Retry-After 7200: job %+v (due − at₁ = %.0f s), want pending and ≥ 7200 s", j, j.due-at1)
					}
					continue
				}
				if j.status != "expired" {
					t.Errorf("Retry-After 90000: job %+v, want expired", j)
				}
				var decision *row
				for i := range rows {
					if rows[i].attempt == 0 {
						decision = &rows[i]
					}
				}
				if decision == nil || decision.status != "expired" || decision.reason != "retry-after beyond delivery lifetime" {
					t.Errorf("rows %+v, want an expired decision row 'retry-after beyond delivery lifetime'", rows)
				}
			}
		})
	}
}

// TestDeliveryTimeoutSameKey: a send that times out is retried with the same key (T16-038).
func TestDeliveryTimeoutSameKey(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				if i == 0 {
					time.Sleep(2 * time.Second)
				}
				w.WriteHeader(http.StatusOK)
			})
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, TimeoutSeconds: 1, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, key := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), TimeoutMs: 1000})
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			rows := e.rows(t, id)
			if len(rows) != 2 || rows[0].status != "retrying" || rows[0].class != "timeout" || rows[1].status != "delivered" {
				t.Errorf("rows %+v, want retrying (timeout) then delivered", rows)
			}
			if k := rc.keys(); len(k) != 1 || k[quotedKey(key)] != 2 {
				t.Errorf("keys %v, want the job key twice", k)
			}
		})
	}
}

// TestWebhookRedirectNotFollowed: a 307 is a permanent failure; its target gets nothing and
// neither the Location nor a secret is kept (T18-021, T16-022).
func TestWebhookRedirectNotFollowed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			b := newReceiver(t, status(200))
			a := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Location", b.URL+"/x?token=t")
				w.WriteHeader(http.StatusTemporaryRedirect)
			})
			const hdr, bearer, signing = "hdr-secret-0123456789", "bearer-secret-0123456789", "signing-secret-0123456789"
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: a.URL + "/hook",
				SecretHeaders: map[string]string{"X-Key": hdr}, Bearer: bearer, Signing: signing}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			if b.count() != 0 {
				t.Errorf("redirect target got %d requests, want 0", b.count())
			}
			rows := e.rows(t, id)
			if len(rows) != 1 || rows[0].status != "failed" || rows[0].class != "http_status" || rows[0].code != "307" ||
				rows[0].err != "send failed: receiver answered HTTP 307" || rows[0].reason != "redirect" {
				t.Errorf("rows %+v, want one failed 307 refused as redirect (#615)", rows)
			}
			bu, _ := url.Parse(b.URL)
			for i, h := range e.dump(t) {
				for _, s := range []string{"/x", "token=", bu.Host} {
					if bytes.Contains(h, []byte(s)) {
						t.Errorf("haystack %d contains %q", i, s)
					}
				}
			}
			for _, s := range []string{hdr, bearer, signing} {
				secretstest.AssertAbsent(t, []byte(s), e.dump(t)...)
			}
		})
	}
}

// resetServer accepts connections, reads one request's headers, records its key, and resets.
func resetServer(t *testing.T) (string, *atomic.Int64, func() []string) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	var n atomic.Int64
	keys := make(chan string, 64)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			n.Add(1)
			go func() {
				buf := make([]byte, 0, 4096)
				tmp := make([]byte, 1024)
				_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
				for !bytes.Contains(buf, []byte("\r\n\r\n")) {
					k, err := conn.Read(tmp)
					if err != nil {
						break
					}
					buf = append(buf, tmp[:k]...)
				}
				for _, line := range strings.Split(string(buf), "\r\n") {
					if v, ok := strings.CutPrefix(line, "Idempotency-Key: "); ok {
						keys <- v
					}
				}
				if tc, ok := conn.(*net.TCPConn); ok {
					_ = tc.SetLinger(0)
				}
				_ = conn.Close()
			}()
		}
	}()
	got := func() []string {
		var out []string
		for {
			select {
			case k := <-keys:
				out = append(out, k)
			default:
				return out
			}
		}
	}
	return "http://" + ln.Addr().String(), &n, got
}

// TestDeliverySendErrorClasses: each transport failure arrives as the secret store's class with
// its fixed text; neither secret is kept (T16-022, T18-030).
func TestDeliverySendErrorClasses(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			const pathSecret, token = "path-secret-0123456789", "bearer-token-0123456789"
			closed, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			closedURL := "http://" + closed.Addr().String()
			_ = closed.Close()
			resetURL, _, resetKeys := resetServer(t)
			tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) }))
			t.Cleanup(tlsSrv.Close)
			plain := newReceiver(t, status(200))
			other := e.newOrg(t)
			cases := []struct {
				name, base, class, status, err string
				org                            core.OrgID
			}{
				{"refused", closedURL, "connect_refused", "retrying", "send failed: receiver refused the connection", e.org},
				{"dns", "http://nohost.example.test", "dns", "retrying", "send failed: receiver host name did not resolve", e.org},
				{"reset", resetURL, "connection_reset", "retrying", "send failed: receiver reset the connection", e.org},
				{"tls", tlsSrv.URL, "tls", "failed", "send failed: TLS handshake with the receiver failed", e.org},
				{"denied", plain.URL, "internal", "failed", "send failed: egress policy refused the receiver", other},
			}
			w := e.start(t, wopts{})
			for _, tc := range cases {
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, tc.org, notifytest.ContactPoint{Retries: 1, Hook: notifytest.Hook{
					URL: tc.base + "/hook/" + pathSecret, Bearer: token}})
				id, key := notifytest.Enqueue(t, e.db, tc.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 2})
				waitFor(t, 60*time.Second, tc.name+": the job to finish", e.done(t, id))
				rows := e.rows(t, id)
				if len(rows) == 0 || rows[0].class != tc.class || rows[0].status != tc.status || rows[0].err != tc.err {
					t.Errorf("%s: rows %+v, want first row class %s status %s error %q", tc.name, rows, tc.class, tc.status, tc.err)
				}
				if tc.name == "reset" {
					ks := resetKeys()
					if len(ks) != 2 || ks[0] != quotedKey(key) || ks[1] != quotedKey(key) {
						t.Errorf("reset: keys %v, want the job key twice (resent)", ks)
					}
				}
			}
			if plain.count() != 0 {
				t.Errorf("the denied organisation reached the receiver %d times", plain.count())
			}
			w.stop()
			for _, s := range []string{pathSecret, token} {
				secretstest.AssertAbsent(t, []byte(s), e.dump(t)...)
			}
		})
	}
}

// runs8 returns every 8-byte run of s.
func runs8(s []byte) [][]byte {
	var out [][]byte
	for i := 0; i+8 <= len(s); i++ {
		out = append(out, s[i:i+8])
	}
	return out
}

// TestDeliveryEchoedSecretNotKept: a receiver echoing the secrets in its body leaves no trace
// of them; only the status, the content type class and the length are kept (T16-016, T18-030).
func TestDeliveryEchoedSecretNotKept(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			const signing, token = "signing-secret-ABCDEFGH", "bearer-token-IJKLMNOP"
			echo := "bad request: " + hex.EncodeToString([]byte(signing)) + " " + hex.EncodeToString([]byte(token)) + " " + token
			rc := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "text/plain")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(echo))
			})
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook",
				Bearer: token, Signing: signing}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			w := e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			w.stop()
			rows := e.rows(t, id)
			if len(rows) != 1 || rows[0].code != "400" || rows[0].ctype != "text" || rows[0].length != strconv.Itoa(len(echo)) {
				t.Errorf("rows %+v, want 400 text length %d", rows, len(echo))
			}
			hay := e.dump(t)
			for _, s := range []string{signing, token} {
				secretstest.AssertAbsent(t, []byte(s), hay...)
				for _, run := range append(runs8([]byte(s)), runs8([]byte(hex.EncodeToString([]byte(s))))...) {
					for i, h := range hay {
						if bytes.Contains(h, run) {
							t.Errorf("haystack %d contains an 8-byte run of a secret", i)
						}
					}
				}
			}
		})
	}
}

// TestDeliverySecretInContentType: a secret echoed in the Content-Type is never stored; only its
// class is (T18-030).
func TestDeliverySecretInContentType(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			const signing, token = "signingsecretQRSTUVWX", "bearertokenYZ012345"
			types := []string{"application/" + token, "text/" + hex.EncodeToString([]byte(signing)),
				"application/x-" + base64.RawURLEncoding.EncodeToString([]byte(token)) + "+json", "application/" + url.QueryEscape(token)}
			want := []string{"other", "other", "json", "other"}
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				w.Header()["Content-Type"] = []string{types[i%len(types)]}
				w.WriteHeader(http.StatusOK)
			})
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook",
				Bearer: token, Signing: signing}})
			w := e.start(t, wopts{workers: 1})
			for i := range types {
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
				waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
				if rows := e.rows(t, id); len(rows) != 1 || rows[0].status != "delivered" || rows[0].ctype != want[i] {
					t.Errorf("content type %d: rows %+v, want delivered %s", i, rows, want[i])
				}
			}
			w.stop()
			for _, s := range []string{signing, token} {
				secretstest.AssertAbsent(t, []byte(s), e.dump(t)...)
			}
		})
	}
}

// panicNotifier panics inside Send with its secret in the panic value.
type panicNotifier struct{}

func (panicNotifier) Kind() string                   { return "panic-test" }
func (panicNotifier) Caps() notify.Caps              { return notify.Caps{} }
func (panicNotifier) Validate(json.RawMessage) error { return nil }
func (panicNotifier) SecretRefs(settings json.RawMessage) (map[string]uuid.UUID, error) {
	var s struct {
		URL struct {
			Ref uuid.UUID `json:"ref"`
		} `json:"url"`
	}
	if err := json.Unmarshal(settings, &s); err != nil {
		return nil, err
	}
	return map[string]uuid.UUID{"url": s.URL.Ref}, nil
}
func (panicNotifier) Render(*notify.RenderedNotification, *notify.DeliveryCtx, redact.Policy) ([]byte, error) {
	return []byte(`{}`), nil
}
func (panicNotifier) Send(_ context.Context, _ *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	panic("x" + string(dc.Secrets["url"]))
}
func (p panicNotifier) Update(ctx context.Context, _ notify.Receipt, n *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return p.Send(ctx, n, dc)
}

// TestDeliverySendPanic: a panic in Send is class internal, logged with frames only; no secret
// is kept and the worker goes on (T18-030).
func TestDeliverySendPanic(t *testing.T) {
	notify.Register(panicNotifier{})
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			const secret = "panic-secret-0123456789"
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{Kind: "panic-test", URL: secret}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			w := e.start(t, wopts{workers: 1})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			rows := e.rows(t, id)
			if len(rows) != 1 || rows[0].class != "internal" || rows[0].status != "failed" || rows[0].err != "send failed: internal error during send" {
				t.Errorf("rows %+v, want one failed internal row", rows)
			}
			rc := newReceiver(t, status(200))
			cp2 := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id2, _ := notifytest.Enqueue(t, e.db, e.org, cp2, notifytest.Job{Notification: notifytest.Fixture(1)})
			waitFor(t, 30*time.Second, "the next job to finish", e.done(t, id2))
			if j := e.job(t, id2); j.status != "delivered" {
				t.Errorf("next job %+v, want delivered", j)
			}
			w.stop()
			logs := e.logs.Bytes()
			if !regexp.MustCompile(`notify_test\.panicNotifier\.Send [^ ]+\.go:[0-9]+`).Match(logs) {
				t.Errorf("logs lack the panic's frames: %s", logs)
			}
			if bytes.Contains(logs, []byte("goroutine ")) {
				t.Error("logs contain a goroutine header")
			}
			secretstest.AssertAbsent(t, []byte(secret), e.dump(t)...)
		})
	}
}

// TestDeliveryRealSecretStore: the real store's values reach the receiver and nowhere else; a 503
// with Retry-After is class http_status and delays the next attempt (T16-022).
func TestDeliveryRealSecretStore(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			const token, hdr, signing = "real-token-0123456789", "real-header-0123456789", "real-signing-0123456789"
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				if i == 0 {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"ok":true}`))
					return
				}
				w.Header().Set("Retry-After", "2")
				w.WriteHeader(http.StatusServiceUnavailable)
			})
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook",
				Bearer: token, SecretHeaders: map[string]string{"X-Key": hdr}, Signing: signing}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			w := e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			r0 := rc.all()[0]
			if r0.header.Get("Authorization") != "Bearer "+token || r0.header.Get("X-Key") != hdr {
				t.Errorf("receiver headers: Authorization %q X-Key %q", r0.header.Get("Authorization"), r0.header.Get("X-Key"))
			}
			mac := hmac.New(sha256.New, []byte(signing))
			mac.Write([]byte(r0.header.Get("X-Pulsus-Timestamp") + "."))
			mac.Write(r0.body)
			if r0.header.Get("X-Pulsus-Signature") != "sha256="+hex.EncodeToString(mac.Sum(nil)) {
				t.Error("the signature does not verify")
			}
			if rows := e.rows(t, id); len(rows) != 1 || rows[0].status != "delivered" || rows[0].class != "NULL" || rows[0].ctype != "json" {
				t.Errorf("rows %+v, want delivered, error_class NULL, content type json", rows)
			}
			id2, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			waitFor(t, 30*time.Second, "the 503's outcome", func() bool {
				rs := e.rows(t, id2)
				return len(rs) == 1 && rs[0].status != "in_flight" && !e.job(t, id2).claimed
			})
			w.stop()
			rows := e.rows(t, id2)
			at1, _ := strconv.ParseFloat(rows[0].at, 64)
			if j := e.job(t, id2); rows[0].class != "http_status" || rows[0].code != "503" || j.due-at1 < 2 {
				t.Errorf("503: row %+v job %+v, want http_status 503 and the next due ≥ 2 s later", rows[0], j)
			}
			for _, s := range []string{token, hdr, signing} {
				secretstest.AssertAbsent(t, []byte(s), e.dump(t)...)
			}
		})
	}
}

// failPolicy fails every Apply.
type failPolicy struct{}

func (failPolicy) Apply(string, string) (string, error) { return "", errors.New("policy engine down") }

// keyFailPolicy fails only on the label key "owner" (applied as a value with no key name).
type keyFailPolicy struct{}

func (keyFailPolicy) Apply(key, value string) (string, error) {
	if key == "" && value == "owner" {
		return "", errors.New("key detector down")
	}
	return redact.Default().Apply(key, value)
}

// loaderFunc adapts a function to redact.Loader.
type loaderFunc func(context.Context, core.OrgID, redact.Source) (redact.Policy, error)

func (f loaderFunc) PolicyFor(ctx context.Context, org core.OrgID, src redact.Source) (redact.Policy, error) {
	return f(ctx, org, src)
}

func redactionFixture() notify.Notification {
	n := notifytest.Fixture(1)
	n.Alerts[0].Labels["owner"] = "ops@example.test"
	n.Alerts[0].Labels["token"] = "abc123def456"
	n.Alerts[0].Annotations["description"] = "contact ana@example.test now"
	n.Reason = "first, escalated by lee@example.test"
	n.Alerts[0].Labels["pager-sam@example.test"] = "on"
	n.Alerts[0].Annotations["ask-joe@example.test"] = "why"
	n.GroupKey = `{}:{ssn="C-998877"}`
	n.GroupLabels = map[string]string{"ssn": "C-998877"}
	return n
}

// TestDeliveryRedactionApplied: the stored and the sent body are the redacted one (T16-019).
func TestDeliveryRedactionApplied(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: redactionFixture()})
			e.start(t, wopts{publicURL: "https://dash.example.test/?contact=kim@example.test"})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			stored := e.job(t, id).body
			if rc.count() != 1 || !bytes.Equal(rc.all()[0].body, stored) {
				t.Fatalf("the receiver got %d requests; want one with the stored body", rc.count())
			}
			for _, leak := range []string{"ops@example.test", "ana@example.test", "abc123def456", "lee@example.test", "kim@example.test",
				"sam@example.test", "joe@example.test", "C-998877"} {
				if bytes.Contains(stored, []byte(leak)) {
					t.Errorf("the stored body contains %q", leak)
				}
				if bytes.Contains(rc.all()[0].body, []byte(leak)) {
					t.Errorf("the sent body contains %q", leak)
				}
			}
		})
	}
}

// TestDeliveryRedactionFailClosed: a failing policy, or an unusable policy (ErrPolicy from the
// loader), sends nothing, stores no body, fails the job and writes one failed redaction decision
// row (T16-019).
func TestDeliveryRedactionFailClosed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			loaders := map[string]redact.Loader{
				"apply": loaderFunc(func(context.Context, core.OrgID, redact.Source) (redact.Policy, error) { return failPolicy{}, nil }),
				"load": loaderFunc(func(context.Context, core.OrgID, redact.Source) (redact.Policy, error) {
					return nil, fmt.Errorf("%w: org policy v3", redact.ErrPolicy)
				}),
				"key": loaderFunc(func(context.Context, core.OrgID, redact.Source) (redact.Policy, error) { return keyFailPolicy{}, nil }),
			}
			for name, l := range loaders {
				rc := newReceiver(t, status(200))
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: redactionFixture()})
				w := e.start(t, wopts{redaction: l})
				waitFor(t, 30*time.Second, name+": the job to finish", e.done(t, id))
				w.stop()
				j := e.job(t, id)
				rows := e.rows(t, id)
				if rc.count() != 0 || len(j.body) != 0 || j.status != "failed" || j.lastErr != "redaction policy failed" {
					t.Errorf("%s: %d requests, body %d bytes, job %+v; want nothing sent or stored and failed 'redaction policy failed'",
						name, rc.count(), len(j.body), j)
				}
				if len(rows) != 1 || rows[0].attempt != 0 || rows[0].status != "failed" || rows[0].class != "redaction" ||
					rows[0].err != "redaction policy failed" || rows[0].reason != "redaction policy failed" {
					t.Errorf("%s: rows %+v, want one attempt-0 failed redaction decision row", name, rows)
				}
			}
		})
	}
}

// orgKey reads an organisation's group key through the secret store.
func (e *env) orgKey(t *testing.T, org core.OrgID) []byte {
	t.Helper()
	var key []byte
	err := e.db.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
		row, found, err := tx.SecretByOwner(ctx, "orgs", uuid.UUID(org), "notify.group-key")
		if err != nil || !found {
			return fmt.Errorf("group key row: found %v, %v", found, err)
		}
		p, err := e.sec.GetForUse(ctx, tx, row.ID, secrets.Owner{Table: "orgs", ID: uuid.UUID(org), Field: "notify.group-key"})
		if err != nil {
			return err
		}
		return p.Use(func(b []byte) error {
			key = make([]byte, hex.DecodedLen(len(b)))
			_, err := hex.Decode(key, b)
			return err
		})
	})
	if err != nil {
		t.Fatalf("read the group key: %v", err)
	}
	return key
}

func bodyGroupKey(t *testing.T, body []byte) string {
	t.Helper()
	var b struct {
		GroupKey string `json:"groupKey"`
	}
	if err := json.Unmarshal(body, &b); err != nil {
		t.Fatalf("body: %v", err)
	}
	return b.GroupKey
}

// TestDeliveryGroupKeyHMAC (#604 plan review): the body's groupKey is the HMAC-SHA256 of the
// internal group key under the organisation's own key, created on first use in the secret store:
// it differs across organisations for the same internal key, the plain SHA-256 never appears,
// and concurrent first uses agree on one key.
func TestDeliveryGroupKeyHMAC(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			other := e.newOrg(t)
			n := notifytest.Fixture(1)
			bodies := map[core.OrgID][]byte{}
			e.start(t, wopts{})
			for _, org := range []core.OrgID{e.org, other} {
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, org, notifytest.ContactPoint{Retries: 0, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
				id, _ := notifytest.Enqueue(t, e.db, org, cp, notifytest.Job{Notification: n, MaxAttempts: 1})
				waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
				bodies[org] = e.job(t, id).body
			}
			plain := sha256.Sum256([]byte(n.GroupKey))
			for org, body := range bodies {
				mac := hmac.New(sha256.New, e.orgKey(t, org))
				mac.Write([]byte(n.GroupKey))
				if got, want := bodyGroupKey(t, body), hex.EncodeToString(mac.Sum(nil)); got != want {
					t.Errorf("groupKey %s, want the HMAC under the organisation's key %s", got, want)
				}
				if bytes.Contains(body, []byte(hex.EncodeToString(plain[:]))) {
					t.Error("the body carries the plain SHA-256 of the internal group key")
				}
			}
			// The key's row keeps no last4 and no key material in any clear column (review r4).
			for org := range bodies {
				row := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT coalesce(last4, 'NULL'), concat_ws('|', id, kind, owner_table, owner_id,
					field, dek_id, ref, aad, last4, rotated_at, created_at) FROM secrets WHERE owner_table = 'orgs' AND owner_id = $1`, uuid.UUID(org))
				if len(row) != 1 || row[0][0] != "NULL" {
					t.Fatalf("group key rows %v, want one with last4 NULL", row)
				}
				key := e.orgKey(t, org)
				secretstest.AssertAbsent(t, []byte(hex.EncodeToString(key)), []byte(row[0][1]))
				secretstest.AssertAbsent(t, key, []byte(row[0][1]))
			}
			if bodyGroupKey(t, bodies[e.org]) == bodyGroupKey(t, bodies[other]) {
				t.Error("two organisations send the same groupKey for one internal key")
			}
			if rc.count() != 1 || bodyGroupKey(t, rc.all()[0].body) != bodyGroupKey(t, bodies[e.org]) {
				t.Errorf("%d requests; want the stored body's groupKey sent once", rc.count())
			}
			// Concurrent first use in a fresh organisation: one key, one answer.
			third := e.newOrg(t)
			ids := make([]string, 8)
			var wg sync.WaitGroup
			for i := range ids {
				wg.Add(1)
				go func() {
					defer wg.Done()
					err := e.db.Tx(itestCtx(t), third, func(ctx context.Context, tx *store.OrgTx) error {
						var err error
						ids[i], err = notify.GroupID(ctx, e.sec, tx, n.GroupKey)
						return err
					})
					if err != nil {
						t.Errorf("GroupID: %v", err)
					}
				}()
			}
			wg.Wait()
			for _, id := range ids {
				if id == "" || id != ids[0] {
					t.Fatalf("concurrent first uses disagree: %v", ids)
				}
			}
			if k := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM secrets WHERE owner_table = 'orgs' AND owner_id = $1", uuid.UUID(third)); k != 1 {
				t.Errorf("%d group keys for one organisation, want 1", k)
			}
		})
	}
}
