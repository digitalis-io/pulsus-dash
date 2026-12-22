//go:build itest

package contacts_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"mime"
	"net"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The test-send itests (#600 §4, T16-028, ALR-061). Times are measured from just before the
// request; the service's start is a little later.

// resultKeys are the eleven properties of ContactPointTestResult.
var resultKeys = map[string]bool{"outcome": true, "integration": true, "kind": true, "job": true, "latencyMs": true, "status": true,
	"contentKind": true, "responseLength": true, "class": true, "reason": true, "host": true}

// hookTo is a webhook's settings for the TLS receiver rc: url (n characters) and its CA.
func hookTo(t *testing.T, rc *receiver, extra map[string]any) map[string]any {
	t.Helper()
	s := map[string]any{"url": value(rc.urlOf(t, 41)), "tls": map[string]any{"caCertPem": rc.pemOf()}}
	for k, v := range extra {
		s[k] = v
	}
	return s
}

// test posts a test send of uid's integration.
func (e *env) test(t *testing.T, uid, integration string) resp {
	t.Helper()
	return e.do(t, http.MethodPost, cpRoute+"/"+uid+"/integrations/"+integration+"/test", "")
}

func keys(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// only fails unless the result's keys are a subset of the eleven.
func only(t *testing.T, r resp) {
	t.Helper()
	for k := range r.body {
		if !resultKeys[k] {
			t.Errorf("result key %q is not one of the eleven", k)
		}
	}
}

func num(v any) int64 {
	f, _ := v.(float64)
	return int64(f)
}

// jobOf is the result's job id.
func jobOf(t *testing.T, r resp) uuid.UUID {
	t.Helper()
	s, _ := r.body["job"].(string)
	id, err := uuid.Parse(s)
	if err != nil {
		t.Fatalf("result %s has no job", r.raw)
	}
	return id
}

// jobs counts the delivery jobs.
func (e *env) jobs(t *testing.T) int64 { return e.count(t, "SELECT count(*) FROM delivery_jobs") }

func (e *env) testAudits(t *testing.T) int64 {
	return e.count(t, "SELECT count(*) FROM audit_events WHERE action = 'contact_point.test'")
}

func between(t *testing.T, what string, d, lo, hi time.Duration) {
	t.Helper()
	if d < lo || d >= hi {
		t.Errorf("%s after %v, want in [%v, %v)", what, d, lo, hi)
	}
}

// warm starts a worker and completes one test send on its own contact point, so the
// organisation's one-time work (its data key and group key, created on the first delivery) is
// done before a test times a send window. It returns the running worker.
func (e *env) warm(t *testing.T) *running {
	t.Helper()
	w := e.worker(t)
	rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
	e.create(t, newCP("warm", 10, hookTo(t, rc, nil)))
	if r := e.test(t, "warm", "a1"); r.body["outcome"] != "success" {
		t.Fatalf("warm-up test send: %d %s", r.status, r.raw)
	}
	return w
}

// TestTestSendSuccess (contract:test-notification; ALR-061, T16-028).
func TestTestSendSuccess(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.worker(t)
			rc := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true,"n":1}`))
			})
			const token = "bearer-token-0123456789"
			e.create(t, newCP("pager", 2, hookTo(t, rc, map[string]any{"auth": map[string]any{"kind": "bearer", "token": value(token)}})))
			r := e.test(t, "pager", "a1")
			if r.status != http.StatusOK || r.elapsed >= 2*time.Second {
				t.Fatalf("test: %d after %v: %s", r.status, r.elapsed, r.raw)
			}
			if got := strings.Join(keys(r.body), ","); got != "contentKind,integration,job,kind,latencyMs,outcome,responseLength,status" {
				t.Errorf("keys %s", got)
			}
			if r.body["outcome"] != "success" || r.body["integration"] != "a1" || r.body["kind"] != "webhook" || num(r.body["status"]) != 200 ||
				r.body["contentKind"] != "json" || num(r.body["responseLength"]) != 17 || num(r.body["latencyMs"]) < 0 {
				t.Errorf("result %s", r.raw)
			}
			job := jobOf(t, r)
			reqs := rc.all()
			if len(reqs) != 1 {
				t.Fatalf("%d requests, want 1", len(reqs))
			}
			var b struct {
				NotificationReason string `json:"notificationReason"`
				Alerts             []struct {
					Labels map[string]string `json:"labels"`
				} `json:"alerts"`
			}
			_ = json.Unmarshal(reqs[0].body, &b)
			if b.NotificationReason != "test" || len(b.Alerts) != 1 || b.Alerts[0].Labels["alertname"] != "TEST" {
				t.Errorf("body %s", reqs[0].body)
			}
			if reqs[0].header.Get("Idempotency-Key") == "" || reqs[0].header.Get("Authorization") != "Bearer "+token {
				t.Errorf("headers %v", reqs[0].header)
			}
			if st := storetest.QueryString(t, e.tdb.SuperURL, "SELECT status FROM notification_deliveries WHERE job_id = $1 AND attempt = 1", job); st != "test" {
				t.Errorf("attempt row status %q, want test", st)
			}
			if n := e.testAudits(t); n != 1 {
				t.Errorf("%d contact_point.test events, want 1", n)
			}
			secretstest.AssertAbsent(t, []byte(token), e.dump(t)...)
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

// TestTestSendNoBodyText (T16-028, T18-030): no receiver text comes back or is kept.
func TestTestSendNoBodyText(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.worker(t)
			const token, signing = "bearer-token-ABCDEFGH", "signing-secret-IJKLMNOP"
			hexTok := hex.EncodeToString([]byte(token))
			echo := hexTok + hex.EncodeToString([]byte(signing)) + base64.StdEncoding.EncodeToString([]byte(token)) + token
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				if i == 0 {
					w.Header().Set("Content-Type", "text/plain")
					w.Header().Set("X-Echo", hexTok)
					w.WriteHeader(http.StatusBadRequest)
					_, _ = w.Write([]byte(echo))
					return
				}
				w.Header().Set("Content-Type", "text/"+hexTok)
				w.WriteHeader(http.StatusOK)
			})
			e.create(t, newCP("pager", 3, hookTo(t, rc, map[string]any{"auth": map[string]any{"kind": "bearer", "token": value(token)},
				"signing": map[string]any{"secret": value(signing)}})))
			r := e.test(t, "pager", "a1")
			only(t, r)
			if r.body["outcome"] != "failed" || num(r.body["status"]) != 400 || r.body["contentKind"] != "text" ||
				num(r.body["responseLength"]) != int64(len(echo)) || r.body["class"] != "http_status" {
				t.Errorf("echo: %s", r.raw)
			}
			r = e.test(t, "pager", "a1")
			only(t, r)
			if r.body["outcome"] != "success" || r.body["contentKind"] != "other" {
				t.Errorf("content type: %s", r.raw)
			}
			hay := e.dump(t)
			for _, s := range []string{token, signing} {
				secretstest.AssertAbsent(t, []byte(s), hay...)
			}
			for _, run := range runs8([]byte(hexTok)) {
				for i, h := range hay {
					if bytes.Contains(h, run) {
						t.Errorf("haystack %d contains an 8-byte run of hex(token)", i)
					}
				}
			}
		})
	}
}

// TestTestSendFailures (ALR-061, T16-028): a refusal, a closed port and a slow receiver.
func TestTestSendFailures(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.worker(t)
			revoked := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "text/plain")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte("token revoked"))
			})
			e.create(t, newCP("revoked", 2, hookTo(t, revoked, nil)))
			r := e.test(t, "revoked", "a1")
			if r.body["outcome"] != "failed" || num(r.body["status"]) != 401 || r.body["contentKind"] != "text" ||
				num(r.body["responseLength"]) != 13 || r.body["class"] != "http_status" {
				t.Errorf("401: %s", r.raw)
			}
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			closed := "https://" + ln.Addr().String() + "/hook"
			_ = ln.Close()
			e.create(t, newCP("closed", 2, map[string]any{"url": value(closed)}))
			r = e.test(t, "closed", "a1")
			if _, ok := r.body["status"]; r.body["outcome"] != "failed" || r.body["class"] != "connect_refused" || ok {
				t.Errorf("closed port: %s", r.raw)
			}
			slow := newReceiver(t, hang(10*time.Second))
			e.create(t, newCP("slow", 3, hookTo(t, slow, nil)))
			start := time.Now()
			r = e.test(t, "slow", "a1")
			if r.elapsed >= 3100*time.Millisecond {
				t.Errorf("slow: answered after %v, want by 3.1 s", r.elapsed)
			}
			if o := r.body["outcome"]; o != "pending" && (o != "failed" || r.body["class"] != "timeout") {
				t.Errorf("slow: %s, want pending or failed timeout", r.raw)
			}
			waitFor(t, 5*time.Second, "the slow request to be cancelled", func() bool {
				all := slow.all()
				return len(all) == 1 && !all[0].cancelled.IsZero()
			})
			if at := slow.all()[0].cancelled.Sub(start); at > 2950*time.Millisecond+20*time.Millisecond {
				t.Errorf("slow request cancelled after %v, want by 2.95 s + 20 ms", at)
			}
		})
	}
}

// TestTestSendNotSent (T16-028): a secret gone, a disabled or unknown integration, and a test
// already running.
func TestTestSendNotSent(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			e.create(t, newCP("gone", 2, hookTo(t, rc, nil)))
			storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM secrets WHERE field = 'a1.url' AND owner_id = (SELECT id FROM contact_points WHERE uid = 'gone')")
			w := e.worker(t)
			r := e.test(t, "gone", "a1")
			if r.body["outcome"] != "failed" || r.body["class"] != "not_sent" || r.body["reason"] != "secret_unusable" {
				t.Errorf("secret gone: %s", r.raw)
			}
			w.stop()
			off := newCP("off", 2, hookTo(t, rc, nil))
			off.Integrations[0]["disabled"] = true
			e.create(t, off)
			if r := e.test(t, "off", "a1"); r.status != http.StatusConflict {
				t.Errorf("disabled: %d %s", r.status, r.raw)
			} else if _, reason := errorOf(r); reason != "integration_disabled" {
				t.Errorf("disabled: %s", r.raw)
			}
			if r := e.test(t, "gone", "zz"); r.status != http.StatusNotFound {
				t.Errorf("unknown integration: %d %s", r.status, r.raw)
			}
			e.create(t, newCP("busy", 2, hookTo(t, rc, nil)))
			jobs := e.jobs(t)
			first := make(chan resp, 1)
			go func() { first <- e.test(t, "busy", "a1") }()
			waitFor(t, 2*time.Second, "the first job", func() bool { return e.jobs(t) == jobs+1 })
			second := e.test(t, "busy", "a1")
			if _, reason := errorOf(second); second.status != http.StatusConflict || reason != "test_running" {
				t.Errorf("second test: %d %s", second.status, second.raw)
			}
			if f := <-first; f.body["outcome"] != "pending" {
				t.Errorf("first test: %s, want pending (no worker)", f.raw)
			}
			if n := e.jobs(t); n != jobs+1 {
				t.Errorf("%d jobs, want one more", n-jobs)
			}
			if rc.count() != 0 {
				t.Errorf("%d requests, want 0", rc.count())
			}
		})
	}
}

// TestTestSendLockHeld (T16-028): a lock held past the timeout answers test_timeout at the
// deadline and leaves nothing behind.
func TestTestSendLockHeld(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.worker(t)
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			e.create(t, newCP("pager", 2, hookTo(t, rc, nil)))
			commit := storetest.InTx(t, e.tdb.SuperURL, "SELECT 1 FROM contact_points WHERE uid = 'pager' FOR UPDATE")
			released := make(chan struct{})
			time.AfterFunc(4*time.Second, func() { commit(); close(released) })
			r := e.test(t, "pager", "a1")
			if code, reason := errorOf(r); r.status != http.StatusServiceUnavailable || code != "unavailable" || reason != "test_timeout" {
				t.Errorf("answer %d %s, want 503 test_timeout", r.status, r.raw)
			}
			between(t, "test_timeout", r.elapsed, 2*time.Second, 2100*time.Millisecond)
			<-released
			time.Sleep(500 * time.Millisecond)
			if e.jobs(t) != 0 || e.testAudits(t) != 0 || rc.count() != 0 {
				t.Errorf("jobs %d, test audits %d, requests %d; want none", e.jobs(t), e.testAudits(t), rc.count())
			}
		})
	}
}

// expiresAt is a job's expires_at.
func (e *env) expiresAt(t *testing.T, job uuid.UUID) time.Time {
	t.Helper()
	s := storetest.QueryString(t, e.tdb.SuperURL, "SELECT (extract(epoch from expires_at) * 1000000)::bigint::text FROM delivery_jobs WHERE id = $1", job)
	us, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		t.Fatalf("job %v: expires_at %q", job, s)
	}
	return time.UnixMicro(us)
}

func near(t *testing.T, what string, got, want time.Time, tol time.Duration) {
	t.Helper()
	if d := got.Sub(want); d < -tol || d > tol {
		t.Errorf("%s off by %v, want within %v", what, d, tol)
	}
}

// TestTestSendLockReleasedMidway (T16-028): a lock released before the deadline still sends
// within it.
func TestTestSendLockReleasedMidway(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, late := range []bool{false, true} {
				e := newEnv(t, c, envOpts{})
				w := e.warm(t)
				rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
				e.create(t, newCP("pager", 4, hookTo(t, rc, nil)))
				if late {
					w.stop()
					time.AfterFunc(3*time.Second, func() { e.worker(t) })
				}
				commit := storetest.InTx(t, e.tdb.SuperURL, "SELECT 1 FROM contact_points WHERE uid = 'pager' FOR UPDATE")
				time.AfterFunc(1500*time.Millisecond, commit)
				start := time.Now()
				r := e.test(t, "pager", "a1")
				job := jobOf(t, r)
				near(t, "expires_at", e.expiresAt(t, job), start.Add(4*time.Second-50*time.Millisecond), 20*time.Millisecond)
				if !late {
					if r.body["outcome"] != "success" || r.elapsed >= 2*time.Second {
						t.Errorf("worker running: %s after %v, want success < 2 s", r.raw, r.elapsed)
					}
					continue
				}
				if r.elapsed >= 4100*time.Millisecond {
					t.Errorf("late worker: answered after %v, want by 4.1 s", r.elapsed)
				}
				waitFor(t, 5*time.Second, "the job to finish", func() bool {
					return storetest.QueryString(t, e.tdb.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", job) != "pending"
				})
				if st := storetest.QueryString(t, e.tdb.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", job); st != "delivered" {
					t.Errorf("late worker: job %s, want delivered", st)
				}
				if reqs := rc.all(); len(reqs) != 1 || reqs[0].at.Sub(start) >= 4*time.Second {
					t.Errorf("late worker: %d requests, want 1 before 4 s", len(reqs))
				}
			}
		})
	}
}

// TestTestSendAfterPreReadBound (T16-028): the 1 s pre-read bound does not cap the send.
func TestTestSendAfterPreReadBound(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.warm(t)
			rc := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
				time.Sleep(1400 * time.Millisecond)
				w.WriteHeader(http.StatusOK)
			})
			e.create(t, newCP("pager", 2, hookTo(t, rc, nil)))
			r := e.test(t, "pager", "a1")
			if r.body["outcome"] != "success" || num(r.body["status"]) != 200 {
				t.Errorf("result %s", r.raw)
			}
			jobOf(t, r)
			between(t, "success", r.elapsed, 1400*time.Millisecond, 2*time.Second)
		})
	}
}

// shrink holds the contact point's row, sets its timeout to 1 s and commits after d.
func shrink(t *testing.T, e *env, uid string, d time.Duration) {
	t.Helper()
	commit := storetest.InTx(t, e.tdb.SuperURL, `UPDATE contact_points SET delivery = jsonb_set(delivery, '{timeoutSeconds}', '1') WHERE uid = $1`, uid)
	time.AfterFunc(d, commit)
}

// TestTestSendCommitRace (T16-028): the deadline and the work's CAS race; test_timeout only
// when the timer wins, and then nothing exists; else pending with a job that is never sent late.
func TestTestSendCommitRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, after := range []bool{false, true} {
				e := newEnv(t, c, envOpts{})
				e.worker(t)
				rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
				e.create(t, newCP("pager", 30, hookTo(t, rc, nil)))
				var start time.Time
				pause := func() { time.Sleep(time.Until(start.Add(1200 * time.Millisecond))) }
				if after {
					contacts.SetHooks(e.svc, contacts.Hooks{AfterCAS: pause})
				} else {
					contacts.SetHooks(e.svc, contacts.Hooks{BeforeCAS: pause})
				}
				shrink(t, e, "pager", 200*time.Millisecond)
				start = time.Now()
				r := e.test(t, "pager", "a1")
				between(t, "the answer", r.elapsed, time.Second, 1100*time.Millisecond)
				if !after {
					if code, reason := errorOf(r); r.status != http.StatusServiceUnavailable || code != "unavailable" || reason != "test_timeout" {
						t.Errorf("before the CAS: %d %s, want 503 test_timeout", r.status, r.raw)
					}
					time.Sleep(time.Second)
					if e.jobs(t) != 0 || e.testAudits(t) != 0 || rc.count() != 0 {
						t.Errorf("before the CAS: jobs %d, audits %d, sends %d; want none", e.jobs(t), e.testAudits(t), rc.count())
					}
					continue
				}
				if r.status != http.StatusOK || r.body["outcome"] != "pending" {
					t.Fatalf("after the CAS: %d %s, want 200 pending", r.status, r.raw)
				}
				job := jobOf(t, r)
				waitFor(t, 10*time.Second, "the job to end", func() bool {
					return e.count(t, "SELECT count(*) FROM delivery_jobs WHERE id = $1 AND status = 'expired'", job) == 1
				})
				if rc.count() != 0 {
					t.Errorf("after the CAS: %d sends, want 0", rc.count())
				}
			}
		})
	}
}

// TestTestSendCommitAckLost (T16-028): a commit whose answer is late still answers pending with
// the job, which is sent once.
func TestTestSendCommitAckLost(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{proxy: true})
			e.worker(t)
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			e.create(t, newCP("pager", 2, hookTo(t, rc, nil)))
			contacts.SetHooks(e.svc, contacts.Hooks{AfterCAS: func() { e.px.holdReplies(3 * time.Second) }})
			r := e.test(t, "pager", "a1")
			if r.status != http.StatusOK || r.body["outcome"] != "pending" {
				t.Fatalf("answer %d %s, want 200 pending", r.status, r.raw)
			}
			between(t, "pending", r.elapsed, 2*time.Second, 2100*time.Millisecond)
			job := jobOf(t, r)
			if n := e.count(t, "SELECT count(*) FROM delivery_jobs WHERE id = $1", job); n != 1 {
				t.Errorf("job rows %d, want 1", n)
			}
			waitFor(t, 5*time.Second, "the send", func() bool { return rc.count() >= 1 })
			time.Sleep(2 * time.Second)
			if n := rc.count(); n != 1 {
				t.Errorf("%d requests, want 1", n)
			}
		})
	}
}

// TestTestSendTimeoutShrinks (T16-028): a timeout lowered under the lock bounds the answer, the
// job's timeout and expiry, and the send.
func TestTestSendTimeoutShrinks(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.worker(t)
			rc := newReceiver(t, hang(5*time.Second))
			e.create(t, newCP("pager", 30, hookTo(t, rc, nil)))
			shrink(t, e, "pager", 300*time.Millisecond)
			start := time.Now()
			r := e.test(t, "pager", "a1")
			if r.elapsed >= 1100*time.Millisecond {
				t.Errorf("answered after %v, want < 1.1 s", r.elapsed)
			}
			if o := r.body["outcome"]; o != "pending" && (o != "failed" || r.body["class"] != "timeout") {
				t.Errorf("result %s, want pending or failed timeout", r.raw)
			}
			job := jobOf(t, r)
			if ms := e.count(t, "SELECT timeout_ms FROM delivery_jobs WHERE id = $1", job); ms != 1000 {
				t.Errorf("timeout_ms %d, want 1000", ms)
			}
			exp := e.expiresAt(t, job)
			near(t, "expires_at", exp, start.Add(950*time.Millisecond), 20*time.Millisecond)
			waitFor(t, 5*time.Second, "the request to be cancelled", func() bool {
				all := rc.all()
				return len(all) == 1 && !all[0].cancelled.IsZero()
			})
			if at := rc.all()[0].cancelled; at.After(exp.Add(20 * time.Millisecond)) {
				t.Errorf("request cancelled %v after expires_at", at.Sub(exp))
			}
		})
	}
}

// TestTestSendPoolExhausted (ALR-061): no connection within 1 s answers test_timeout at 1 s.
func TestTestSendPoolExhausted(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{pool: 2})
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			e.create(t, newCP("pager", 5, hookTo(t, rc, nil)))
			release := make(chan struct{})
			var held sync.WaitGroup
			for range 2 {
				held.Add(1)
				go func() {
					_ = e.svcDB.Tx(context.Background(), e.org, func(context.Context, *store.OrgTx) error {
						held.Done()
						<-release
						return nil
					})
				}()
			}
			held.Wait()
			r := e.test(t, "pager", "a1")
			close(release)
			if code, reason := errorOf(r); r.status != http.StatusServiceUnavailable || code != "unavailable" || reason != "test_timeout" {
				t.Errorf("answer %d %s, want 503 test_timeout", r.status, r.raw)
			}
			between(t, "test_timeout", r.elapsed, time.Second, 1100*time.Millisecond)
		})
	}
}

// TestTestSendStalledCleanup (ALR-061): Postgres frozen after the lock answers test_timeout at
// the deadline; the work ends within the rollback bound and the pool recovers.
func TestTestSendStalledCleanup(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{proxy: true})
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			e.create(t, newCP("pager", 2, hookTo(t, rc, nil)))
			done := make(chan time.Time, 1)
			contacts.SetHooks(e.svc, contacts.Hooks{AfterLock: e.px.freeze, WorkDone: func() { done <- time.Now() }})
			start := time.Now()
			r := e.test(t, "pager", "a1")
			if code, reason := errorOf(r); r.status != http.StatusServiceUnavailable || code != "unavailable" || reason != "test_timeout" {
				t.Errorf("answer %d %s, want 503 test_timeout", r.status, r.raw)
			}
			between(t, "test_timeout", r.elapsed, 2*time.Second, 2100*time.Millisecond)
			select {
			case at := <-done:
				if at.Sub(start) > 7200*time.Millisecond {
					t.Errorf("work ended after %v, want by 7.2 s", at.Sub(start))
				}
			case <-time.After(10 * time.Second):
				t.Fatal("the work did not end")
			}
			e.px.thaw()
			contacts.SetHooks(e.svc, contacts.Hooks{})
			if l := e.do(t, http.MethodGet, cpRoute, ""); l.status != http.StatusOK {
				t.Errorf("list after the stall: %d %s", l.status, l.raw)
			}
			if e.jobs(t) != 0 {
				t.Errorf("%d jobs, want 0", e.jobs(t))
			}
		})
	}
}

// TestTestSendLongLockWait (#600 review r1): the commit's 5 s budget starts when COMMIT is issued,
// so a lock wait longer than 5 s with send time left still commits and sends.
func TestTestSendLongLockWait(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.worker(t)
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			e.create(t, newCP("pager", 30, hookTo(t, rc, nil)))
			commit := storetest.InTx(t, e.tdb.SuperURL, "SELECT 1 FROM contact_points WHERE uid = 'pager' FOR UPDATE")
			time.AfterFunc(6*time.Second, commit)
			r := e.test(t, "pager", "a1")
			if r.status != http.StatusOK || r.body["outcome"] != "success" || r.elapsed >= 10*time.Second {
				t.Fatalf("answer %d %s after %v, want success soon after the 6 s lock", r.status, r.raw, r.elapsed)
			}
			job := jobOf(t, r)
			if st := storetest.QueryString(t, e.tdb.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", job); st != "delivered" || rc.count() != 1 {
				t.Errorf("job %s, %d requests; want delivered and 1", st, rc.count())
			}
		})
	}
}

// TestTestSendExpiredDuringLockWait (#600 review r1): admission judges a pending test after the
// lock wait: an unclaimed job that expired meanwhile does not block a new test.
func TestTestSendExpiredDuringLockWait(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			e.create(t, newCP("pager", 3, hookTo(t, rc, nil)))
			first := make(chan resp, 1)
			go func() { first <- e.test(t, "pager", "a1") }()
			waitFor(t, 2*time.Second, "the first job", func() bool { return e.jobs(t) == 1 })
			job1 := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM delivery_jobs"))
			exp1 := e.expiresAt(t, job1)
			commit := storetest.InTx(t, e.tdb.SuperURL, "SELECT 1 FROM contact_points WHERE uid = 'pager' FOR UPDATE")
			// The second test's transaction begins before the first job expires and waits on the
			// lock until after it.
			time.AfterFunc(time.Until(exp1.Add(300*time.Millisecond)), commit)
			time.Sleep(time.Until(exp1.Add(-1950 * time.Millisecond))) // the second's D is 1 s after the first's
			second := e.test(t, "pager", "a1")
			if second.status != http.StatusOK || second.body["outcome"] != "pending" {
				t.Errorf("second test: %d %s, want 200 pending", second.status, second.raw)
			}
			<-first
			// pending means the second's COMMIT was issued, not that it has landed yet.
			waitFor(t, 5*time.Second, "the second job", func() bool { return e.jobs(t) == 2 })
		})
	}
}

// TestTestSendStatusOutOfRange (#600 review r4): a receiver answering 600 is a failed send without
// a status; the result conforms to ContactPointTestResult (the harness checks it).
func TestTestSendStatusOutOfRange(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.worker(t)
			rc := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(600) })
			e.create(t, newCP("pager", 3, hookTo(t, rc, nil)))
			r := e.test(t, "pager", "a1")
			_, hasStatus := r.body["status"]
			if r.status != http.StatusOK || r.body["outcome"] != "failed" || r.body["class"] != "internal" || hasStatus || rc.count() != 1 {
				t.Errorf("result %d %s, want failed, class internal, no status, one request", r.status, r.raw)
			}
			job := jobOf(t, r)
			if code := storetest.QueryString(t, e.tdb.SuperURL, "SELECT coalesce(response_code::text, 'NULL') FROM notification_deliveries WHERE job_id = $1 AND attempt = 1", job); code != "NULL" {
				t.Errorf("stored response_code %s, want NULL", code)
			}
		})
	}
}

// TestTestSendMarkAckLost (#600 review r5): the worker's mark commits but its acknowledgement is
// lost before expires_at: nothing is sent, the attempt is closed failed with no latency, and the
// answer is exactly {failed, not_sent, reason internal} (the harness checks it against OpenAPI).
func TestTestSendMarkAckLost(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			e.create(t, newCP("pager", 10, hookTo(t, rc, nil)))
			// The worker runs on one connection through its own proxy. Inside the mark
			// transaction every reply is held, so COMMIT lands but its answer does not; 300 ms
			// later the connection is dropped, well before expires_at.
			px := newProxy(t, e.tdb.AppURL)
			wdb, err := store.Open(itestCtx(t), px.url, 1)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(wdb.Close)
			var once sync.Once
			e.workerOn(t, wdb, 1, func(p notify.HookPoint, _ *notify.HookInfo) bool {
				if p == notify.HookInMark {
					once.Do(func() {
						px.holdReplies(time.Minute)
						time.AfterFunc(300*time.Millisecond, func() { px.drop(); px.thaw() })
					})
				}
				return true
			})
			r := e.test(t, "pager", "a1")
			if got := strings.Join(keys(r.body), ","); r.status != http.StatusOK || got != "class,integration,job,kind,outcome,reason" ||
				r.body["outcome"] != "failed" || r.body["class"] != "not_sent" || r.body["reason"] != "internal" {
				t.Fatalf("answer %d %s, want exactly {failed, not_sent, internal} with integration, kind and job", r.status, r.raw)
			}
			job := jobOf(t, r)
			rows := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT attempt::text, status, coalesce(latency_ms::text, 'NULL') FROM notification_deliveries
				WHERE job_id = $1 ORDER BY attempt`, job)
			if len(rows) != 1 || rows[0][0] != "1" || rows[0][1] != "failed" || rows[0][2] != "NULL" {
				t.Errorf("rows %v, want the committed mark (attempt 1) closed failed with no latency", rows)
			}
			if rc.count() != 0 {
				t.Errorf("%d requests, want 0", rc.count())
			}
		})
	}
}

// TestTestSendSlackAndEmail (contract:test-notification, ALR-061, T16-028, #574): a Slack and an
// email test send succeed with [TEST] in Slack's text and the email's Subject and text; a Slack 403
// invalid_token fails http_status 403 and an email 550 fails smtp_reply 550.
func TestTestSendSlackAndEmail(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			eg := egress.New(egress.Policy{Mode: egress.ModeOpen, AllowHTTP: true, Exceptions: map[core.OrgID][]netip.Prefix{e.org: {netip.MustParsePrefix("127.0.0.0/8")}}},
				egress.Options{})
			e.workerWith(t, e.db, 4, nil, eg)
			var mu sync.Mutex
			var slackBodies [][]byte
			chat := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				mu.Lock()
				slackBodies = append(slackBodies, b)
				mu.Unlock()
				if strings.HasSuffix(r.URL.Path, "/revoked") {
					w.WriteHeader(http.StatusForbidden)
					_, _ = w.Write([]byte("invalid_token"))
					return
				}
				_, _ = w.Write([]byte("ok"))
			}))
			t.Cleanup(chat.Close)
			relay := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPStartTLS})
			refusing := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPStartTLS, On: func(_ int, at string) notifytest.SMTPStep {
				if at == "RCPT" {
					return notifytest.SMTPStep{Reply: "550 5.1.1 no such mailbox"}
				}
				return notifytest.SMTPStep{}
			}})
			mailTo := func(srv *notifytest.SMTPServer) map[string]any {
				return map[string]any{"host": "127.0.0.1", "port": int(srv.Port), "from": "alerts@example.test", "to": []any{"ops@example.test"},
					"tls": map[string]any{"caCertPem": srv.CAPEM}}
			}
			integ := func(kind string, settings map[string]any) []map[string]any {
				return []map[string]any{{"uid": "a1", "kind": kind, "settings": settings}}
			}
			e.create(t, cp{UID: "chat", Name: "Chat", Delivery: map[string]any{"timeoutSeconds": 5}, Integrations: integ("slack", map[string]any{"url": value(chat.URL + "/services/ok")})})
			e.create(t, cp{UID: "chat-revoked", Name: "Chat revoked", Delivery: map[string]any{"timeoutSeconds": 5},
				Integrations: integ("slack", map[string]any{"url": value(chat.URL + "/services/revoked")})})
			e.create(t, cp{UID: "mail", Name: "Mail", Delivery: map[string]any{"timeoutSeconds": 5}, Integrations: integ("email", mailTo(relay))})
			e.create(t, cp{UID: "mail-refused", Name: "Mail refused", Delivery: map[string]any{"timeoutSeconds": 5}, Integrations: integ("email", mailTo(refusing))})

			if r := e.test(t, "chat", "a1"); r.body["outcome"] != "success" || r.body["kind"] != "slack" || num(r.body["status"]) != 200 {
				t.Errorf("slack: %s", r.raw)
			}
			mu.Lock()
			first := slackBodies[0]
			mu.Unlock()
			var sb struct {
				Text string `json:"text"`
			}
			if err := json.Unmarshal(first, &sb); err != nil || !strings.HasPrefix(sb.Text, "[TEST] ") {
				t.Errorf("slack text %q (%v), want the [TEST] prefix", sb.Text, err)
			}
			if r := e.test(t, "chat-revoked", "a1"); r.body["outcome"] != "failed" || num(r.body["status"]) != 403 || r.body["class"] != "http_status" {
				t.Errorf("slack 403: %s", r.raw)
			}
			if r := e.test(t, "mail", "a1"); r.body["outcome"] != "success" || r.body["kind"] != "email" || num(r.body["status"]) != 250 {
				t.Errorf("email: %s", r.raw)
			}
			d := relay.Data()
			if len(d) != 1 {
				t.Fatalf("%d messages", len(d))
			}
			msg, err := mail.ReadMessage(bytes.NewReader(d[0]))
			if err != nil {
				t.Fatal(err)
			}
			subj, _ := new(mime.WordDecoder).DecodeHeader(msg.Header.Get("Subject"))
			if !strings.HasPrefix(subj, "[TEST] ") || !bytes.Contains(d[0], []byte("\r\n\r\n[TEST] ")) {
				t.Errorf("email subject %q or text lack the [TEST] prefix", subj)
			}
			if r := e.test(t, "mail-refused", "a1"); r.body["outcome"] != "failed" || num(r.body["status"]) != 550 || r.body["class"] != "smtp_reply" {
				t.Errorf("email 550: %s", r.raw)
			}
		})
	}
}

// TestEmailPasswordRebind (#574 review r1 #1): a save that keeps the SMTP password while the relay
// identity changes (host, port, security, TLS server name or CAs) is refused with
// contact.secret.rebind_required; a save that supplies the password again or drops auth is
// accepted, as is one that changes only the recipients. Settings edited outside the API (the host
// moved under the stored password) make the test send answer the same 422, and nothing reaches the
// new relay.
func TestEmailPasswordRebind(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.worker(t)
			relay := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS})
			other := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS})
			mail := func(srv *notifytest.SMTPServer, pw any, extra ...any) map[string]any {
				s := map[string]any{"host": "127.0.0.1", "port": int(srv.Port), "security": "tls", "from": "alerts@example.test",
					"to": []any{"ops@example.test"}, "tls": map[string]any{"caCertPem": srv.CAPEM}}
				if pw != nil {
					s["auth"] = map[string]any{"username": "relay-user", "password": pw}
				}
				for i := 0; i+1 < len(extra); i += 2 {
					s[extra[i].(string)] = extra[i+1]
				}
				return s
			}
			body := func(settings map[string]any) string {
				return cp{UID: "mail", Name: "Mail", Delivery: map[string]any{"timeoutSeconds": 5},
					Integrations: []map[string]any{{"uid": "m", "kind": "email", "settings": settings}}}.json(t)
			}
			const ptr = "/integrations/0/settings/auth/password contact.secret.rebind_required"
			if r := e.do(t, http.MethodPost, cpRoute, body(mail(relay, value("pw-0123456789")))); r.status != http.StatusCreated {
				t.Fatalf("create: %d %s", r.status, r.raw)
			}
			if r := e.test(t, "mail", "m"); r.body["outcome"] != "success" {
				t.Fatalf("test send to the bound relay: %s", r.raw)
			}
			version := 1
			put := func(settings map[string]any) resp {
				t.Helper()
				r := e.do(t, http.MethodPut, cpRoute+"/mail", body(settings), "If-Match", `"`+strconv.Itoa(version)+`"`)
				if r.status == http.StatusOK {
					version++
				}
				return r
			}
			keep := map[string]any{"keep": true}
			for name, s := range map[string]map[string]any{
				"host":       mail(relay, keep, "host", notifytest.SMTPName),
				"port":       mail(other, keep),
				"security":   mail(relay, keep, "security", "starttls"),
				"serverName": mail(relay, keep, "tls", map[string]any{"caCertPem": relay.CAPEM, "serverName": "other.example.test"}),
				"CA":         mail(relay, keep, "tls", map[string]any{"caCertPem": other.CAPEM}),
			} {
				if r := put(s); r.status != http.StatusUnprocessableEntity || !contains(fields(r), ptr) {
					t.Errorf("%s changed, password kept: %d %s, want 422 rebind_required", name, r.status, r.raw)
				}
			}
			if r := put(mail(relay, keep, "to", []any{"lead@example.test"})); r.status != http.StatusOK {
				t.Errorf("recipients changed, password kept: %d %s", r.status, r.raw)
			}
			// The verification name is the effective one: naming the host explicitly, then dropping
			// that name again, keeps the password (#574 review r2 #7).
			named := map[string]any{"caCertPem": relay.CAPEM, "serverName": "127.0.0.1"}
			if r := put(mail(relay, keep, "tls", named)); r.status != http.StatusOK {
				t.Errorf("the host named explicitly, password kept: %d %s", r.status, r.raw)
			}
			if r := put(mail(relay, keep)); r.status != http.StatusOK {
				t.Errorf("the explicit name dropped, password kept: %d %s", r.status, r.raw)
			}
			if r := put(mail(other, value("pw-for-the-other-relay"))); r.status != http.StatusOK {
				t.Errorf("relay changed, password supplied: %d %s", r.status, r.raw)
			}
			if r := put(mail(relay, nil)); r.status != http.StatusOK {
				t.Errorf("relay changed, auth dropped: %d %s", r.status, r.raw)
			}
			if r := put(mail(relay, value("pw-0123456789"))); r.status != http.StatusOK {
				t.Fatalf("back to the first relay: %d %s", r.status, r.raw)
			}
			// An edit outside the API moves the relay under the stored password.
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,settings,port}', to_jsonb($1::int))
				WHERE uid = 'mail'`, int(other.Port))
			before := other.Conns()
			if r := e.test(t, "mail", "m"); r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/integrations/0/settings/auth/password contact.secret.rebind_required") {
				t.Errorf("test send with an unbound password: %d %s, want 422 rebind_required", r.status, r.raw)
			}
			if other.Conns() != before {
				t.Errorf("%d connections to the moved relay, want none", other.Conns()-before)
			}
		})
	}
}

// legacyRelayHash is the unversioned binding an earlier build wrote: the trailing dot of the
// override trimmed, so a dotted IPv4 override hashed like the undotted one.
func legacyRelayHash(host string, port int, security, serverName, caPEM string) string {
	ca := sha256.Sum256([]byte(caPEM))
	h := sha256.New()
	for _, part := range []string{"relay-v1", strings.ToLower(strings.TrimSuffix(host, ".")), strconv.Itoa(port), security,
		strings.ToLower(strings.TrimSuffix(serverName, ".")), hex.EncodeToString(ca[:])} {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}

// TestEmailLegacyRelayBinding (#574 review r4 #8): a row carrying the dotted override 127.0.0.1.
// and the unversioned binding an earlier derivation wrote cannot keep its password: a save to the
// undotted override is 422 contact.secret.rebind_required and the row is unchanged; edited to the
// undotted override outside the API, its test send is refused the same way and its job fails
// before any connection to the relay (whose certificate holds only the IP).
func TestEmailLegacyRelayBinding(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.worker(t)
			relay := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS, CertIPs: []net.IP{net.IPv4(127, 0, 0, 1)}})
			settings := func(serverName string, pw any) map[string]any {
				return map[string]any{"host": "127.0.0.1", "port": int(relay.Port), "security": "tls", "from": "alerts@example.test",
					"to": []any{"ops@example.test"}, "tls": map[string]any{"caCertPem": relay.CAPEM, "serverName": serverName},
					"auth": map[string]any{"username": "relay-user", "password": pw}}
			}
			body := func(s map[string]any) string {
				return cp{UID: "legacy", Name: "Legacy", Delivery: map[string]any{"timeoutSeconds": 5},
					Integrations: []map[string]any{{"uid": "m", "kind": "email", "settings": s}}}.json(t)
			}
			if r := e.do(t, http.MethodPost, cpRoute, body(settings("127.0.0.1", value("pw-0123456789")))); r.status != http.StatusCreated {
				t.Fatalf("create: %d %s", r.status, r.raw)
			}
			// The row as the earlier build stored it: the dotted override and its unversioned hash.
			legacy := legacyRelayHash("127.0.0.1", int(relay.Port), "tls", "127.0.0.1.", relay.CAPEM)
			if legacy != legacyRelayHash("127.0.0.1", int(relay.Port), "tls", "127.0.0.1", relay.CAPEM) {
				t.Fatal("fixture: the legacy hash does not trim the dot")
			}
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET integrations = jsonb_set(jsonb_set(integrations,
				'{0,settings,tls,serverName}', '"127.0.0.1."'), '{0,settings,auth,relay}', to_jsonb($1::text)) WHERE uid = 'legacy'`, legacy)
			before := e.stored(t, "legacy")
			r := e.do(t, http.MethodPut, cpRoute+"/legacy", body(settings("127.0.0.1", map[string]any{"keep": true})), "If-Match", `"1"`)
			if r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/integrations/0/settings/auth/password contact.secret.rebind_required") {
				t.Errorf("keeping the password over a legacy binding: %d %s, want 422 rebind_required", r.status, r.raw)
			}
			if after := e.stored(t, "legacy"); after != before {
				t.Errorf("the row changed: %s", after)
			}
			// The edit the earlier binding would have accepted, made outside the API.
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET integrations = jsonb_set(integrations,
				'{0,settings,tls,serverName}', '"127.0.0.1"') WHERE uid = 'legacy'`)
			if r := e.test(t, "legacy", "m"); r.status != http.StatusUnprocessableEntity ||
				!contains(fields(r), "/integrations/0/settings/auth/password contact.secret.rebind_required") {
				t.Errorf("test send over a legacy binding: %d %s, want 422 rebind_required", r.status, r.raw)
			}
			job := uuid.New()
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx,
				integration_kind, kind, due_at, max_attempts, timeout_ms, expires_at, fencing, payload)
				SELECT org_id, $1::uuid, sha256(convert_to($2::text, 'UTF8')), id, 'm', 0, 'email', 'notification', now(), 1, 5000, now() + interval '1 hour', 1,
				'{"v":1,"groupKey":"g","status":"firing","routeId":"r","reason":"first","routePath":["r"],"groupLabels":{},"commonLabels":{},"commonAnnotations":{},"alerts":[]}'::jsonb
				FROM contact_points WHERE uid = 'legacy'`, job, job.String())
			waitFor(t, 30*time.Second, "the legacy job", func() bool {
				return storetest.QueryString(t, e.tdb.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", job) != "pending"
			})
			if st := storetest.QueryString(t, e.tdb.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", job); st != "failed" {
				t.Errorf("the legacy job is %s, want failed", st)
			}
			if relay.Conns() != 0 {
				t.Errorf("%d connections to the relay, want none", relay.Conns())
			}
		})
	}
}
