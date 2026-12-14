//go:build itest

package notify_test

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The claim tests (ADR-0074): claims last 3·timeout + 10 s, so with a 1 s timeout a claim left
// by a killed worker is taken over after 13 s.

const claimWait = 60 * time.Second

// anchoredLifetime is the lifetime of a test job anchored at its claim (expiryAnchor): long enough
// for the steps of one run before the one a test delays, on a loaded host (#643: they took up to
// 2.3 s at a load average of 55 on 16 cores, and over 3 s at 100).
const anchoredLifetime = 10 * time.Second

// clockRes is the slack for comparing a local instant with a Postgres timestamp (microseconds).
const clockRes = time.Millisecond

func statuses(rows []row) []string {
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.status)
	}
	return out
}

func equal(a []string, b ...string) bool { return slices.Equal(a, b) }

// oneSecond seeds a contact point with a 1 s timeout and enqueues one job.
func (e *env) oneSecond(t *testing.T, rc *receiver, retries int, j notifytest.Job) (uuid.UUID, [32]byte) {
	t.Helper()
	cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: retries, TimeoutSeconds: 1, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
	if j.Notification.V == 0 {
		j.Notification = notifytest.Fixture(1)
	}
	j.TimeoutMs, j.MaxAttempts = 1000, int64(retries+1)
	return notifytest.Enqueue(t, e.db, e.org, cp, j)
}

// TestDeliveryClaimExpiryResends (itest:delivery-claim-expiry): a worker killed after its send
// leaves an in_flight row; after the claim expires another worker marks it unknown and resends
// the same key and bytes.
func TestDeliveryClaimExpiryResends(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, key := e.oneSecond(t, rc, 5, notifytest.Job{})
			var a *running
			a = e.start(t, wopts{workers: 1, at: killAt(notify.HookAfterSend, 1, func() { a.kill() })})
			waitFor(t, 30*time.Second, "A's send", func() bool { return rc.count() == 1 })
			killed := time.Now()
			e.start(t, wopts{})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			if since := time.Since(killed); since < 11*time.Second {
				t.Errorf("resent %v after the kill, want after the 13 s claim", since)
			}
			reqs := rc.all()
			if len(reqs) != 2 || !bytes.Equal(reqs[0].body, reqs[1].body) || reqs[0].header.Get("Idempotency-Key") != quotedKey(key) ||
				reqs[1].header.Get("Idempotency-Key") != quotedKey(key) {
				t.Errorf("%d requests; want 2 with the job key and equal bodies", len(reqs))
			}
			rows := e.rows(t, id)
			if len(rows) != 2 || rows[0].attempt != 1 || rows[0].status != "unknown" || rows[1].attempt != 2 || rows[1].status != "delivered" {
				t.Errorf("rows %+v, want attempt 1 unknown, attempt 2 delivered", rows)
			}
			if j := e.job(t, id); j.lost != 1 || j.status != "delivered" {
				t.Errorf("job %+v, want delivered with lost_resends 1", j)
			}
		})
	}
}

// TestDeliveryStaleSend: a paused worker sends after takeover with the same key and bytes; its
// late result updates its own row, so there is one row per HTTP attempt.
func TestDeliveryStaleSend(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, key := e.oneSecond(t, rc, 5, notifytest.Job{})
			var aRows atomic.Int64
			aRows.Store(-1)
			var paused atomic.Bool
			e.start(t, wopts{workers: 1,
				at: func(p notify.HookPoint, _ *notify.HookInfo) bool {
					if p == notify.HookAfterMark && paused.CompareAndSwap(false, true) {
						time.Sleep(14 * time.Second)
					}
					return true
				},
				finalised: func(info *notify.HookInfo, rows int64) {
					if info.Attempt == 1 {
						aRows.Store(rows)
					}
				}})
			waitFor(t, 30*time.Second, "A's mark", func() bool { return len(e.rows(t, id)) == 1 })
			e.start(t, wopts{})
			waitFor(t, claimWait, "both sends recorded", func() bool {
				rs := e.rows(t, id)
				return len(rs) == 2 && rs[0].status == "delivered" && rs[1].status == "delivered" && aRows.Load() >= 0
			})
			reqs := rc.all()
			if len(reqs) != 2 || !bytes.Equal(reqs[0].body, reqs[1].body) || reqs[0].header.Get("Idempotency-Key") != quotedKey(key) ||
				reqs[1].header.Get("Idempotency-Key") != quotedKey(key) {
				t.Errorf("%d requests; want 2 with one key and equal bodies", len(reqs))
			}
			rows := e.rows(t, id)
			if len(rows) != 2 || rows[0].attempt != 1 || rows[1].attempt != 2 {
				t.Errorf("rows %+v, want exactly attempts 1 and 2", rows)
			}
			if n := aRows.Load(); n != 0 {
				t.Errorf("A's job update changed %d rows, want 0", n)
			}
			var counts map[string]int64
			err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				counts, err = tx.DeliveryOutcomeCounts(ctx, e.cpOf(t, id), time.Now().Add(-time.Hour))
				return err
			})
			if err != nil || len(counts) != 1 || counts["delivered"] != 2 {
				t.Errorf("DeliveryOutcomeCounts = %v, %v; want {delivered: 2}", counts, err)
			}
		})
	}
}

func (e *env) cpOf(t *testing.T, job uuid.UUID) uuid.UUID {
	t.Helper()
	u, err := uuid.Parse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT contact_point_id::text FROM delivery_jobs WHERE id = $1", job))
	if err != nil {
		t.Fatal(err)
	}
	return u
}

// TestDeliveryMarkFenced: a worker paused before its mark until another reclaimed the job finds
// its mark fenced, sends nothing and releases its values.
func TestDeliveryMarkFenced(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, _ := e.oneSecond(t, rc, 5, notifytest.Job{})
			release := make(chan struct{})
			var plains []secrets.Plain
			var mu sync.Mutex
			var once sync.Once
			e.start(t, wopts{workers: 1,
				at: func(p notify.HookPoint, info *notify.HookInfo) bool {
					if p == notify.HookBeforeMark {
						first := false
						once.Do(func() { first = true })
						if first {
							mu.Lock()
							plains = info.Plains
							mu.Unlock()
							<-release
						}
					}
					return true
				},
				finalised: func(*notify.HookInfo, int64) {}})
			waitFor(t, 30*time.Second, "A to claim", func() bool { return e.job(t, id).token == 1 })
			e.start(t, wopts{})
			waitFor(t, claimWait, "B to deliver", e.done(t, id))
			close(release)
			time.Sleep(2 * time.Second) // A resumes: its mark is fenced
			if n := rc.count(); n != 1 {
				t.Errorf("%d requests, want 1 (B's)", n)
			}
			rows := e.rows(t, id)
			if len(rows) != 1 || rows[0].status != "delivered" {
				t.Errorf("rows %+v, want B's one delivered row", rows)
			}
			mu.Lock()
			defer mu.Unlock()
			if len(plains) == 0 {
				t.Fatal("A's hook saw no secret values")
			}
			if err := plains[0].Use(func([]byte) error { return nil }); !errors.Is(err, secrets.ErrUsed) {
				t.Errorf("A's value Use = %v, want ErrUsed (released)", err)
			}
		})
	}
}

// TestDeliveryPreSendCrashesStillSend: crashes before the mark cost nothing: the job is sent
// once by the next healthy worker with attempt 1.
func TestDeliveryPreSendCrashesStillSend(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, _ := e.oneSecond(t, rc, 5, notifytest.Job{})
			for i := range 3 {
				var w *running
				w = e.start(t, wopts{workers: 1, at: killAt(notify.HookBeforeMark, 1, func() { w.kill() })})
				waitFor(t, claimWait, "crash before the mark", func() bool { return e.job(t, id).token == int64(i+1) })
				time.Sleep(200 * time.Millisecond)
				w.stop()
			}
			e.start(t, wopts{})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			rows := e.rows(t, id)
			if rc.count() != 1 || len(rows) != 1 || rows[0].attempt != 1 || rows[0].status != "delivered" {
				t.Errorf("%d requests, rows %+v; want 1 request and attempt 1 delivered", rc.count(), rows)
			}
			if j := e.job(t, id); j.lost != 0 || j.status != "delivered" {
				t.Errorf("job %+v, want delivered with lost_resends 0", j)
			}
		})
	}
}

// TestDeliveryExpiresUnsent: a job that is never sent within its lifetime ends expired with a
// decision row counted by the health counts and the metric.
func TestDeliveryExpiresUnsent(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, _ := e.oneSecond(t, rc, 5, notifytest.Job{Lifetime: 5 * time.Second})
			var w *running
			w = e.start(t, wopts{workers: 1, at: killAt(notify.HookBeforeMark, 1, func() { w.kill() })})
			waitFor(t, 30*time.Second, "the crash", func() bool { return e.job(t, id).token == 1 })
			time.Sleep(200 * time.Millisecond)
			w.stop()
			h := e.start(t, wopts{})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			if rc.count() != 0 {
				t.Errorf("%d requests, want 0", rc.count())
			}
			rows := e.rows(t, id)
			if j := e.job(t, id); j.status != "expired" || len(rows) != 1 || rows[0].attempt != 0 || rows[0].status != "expired" ||
				rows[0].reason != "not sent within delivery lifetime" {
				t.Errorf("job %+v rows %+v; want expired with one decision row 'not sent within delivery lifetime'", j, rows)
			}
			if v := metric(t, h.reg, "dash_alerting_delivery_attempts_total", map[string]string{"outcome": "expired"}); v != 1 {
				t.Errorf("attempts_total{expired} = %v, want 1", v)
			}
			var counts map[string]int64
			err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				counts, err = tx.DeliveryOutcomeCounts(ctx, e.cpOf(t, id), time.Now().Add(-time.Hour))
				return err
			})
			if err != nil || counts["expired"] != 1 {
				t.Errorf("DeliveryOutcomeCounts = %v, %v; want expired 1", counts, err)
			}
		})
	}
}

// TestDeliveryLostResendMaxAttempts1: with no retries, an unknown outcome is still resent.
func TestDeliveryLostResendMaxAttempts1(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, _ := e.oneSecond(t, rc, 0, notifytest.Job{})
			var a *running
			a = e.start(t, wopts{workers: 1, at: killAt(notify.HookAfterSend, 1, func() { a.kill() })})
			waitFor(t, 30*time.Second, "A's send", func() bool { return rc.count() == 1 })
			e.start(t, wopts{})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			if rows := e.rows(t, id); rc.count() != 2 || !equal(statuses(rows), "unknown", "delivered") {
				t.Errorf("%d requests, rows %+v; want 2 and unknown, delivered", rc.count(), rows)
			}
		})
	}
}

// TestDeliveryUnknownNeverFails: unknown outcomes never count against max_attempts and never
// fail a notification: (a) five crashes after the mark, then a send; (b) crashes until the
// lifetime ends: expired, never failed.
func TestDeliveryUnknownNeverFails(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			for _, part := range []string{"a", "b"} {
				t.Run(part, func(t *testing.T) {
					t.Parallel()
					e := newEnv(t, c)
					rc := newReceiver(t, status(200))
					j := notifytest.Job{}
					kills := 5
					if part == "b" {
						j.Lifetime, kills = 40*time.Second, 1000
					}
					id, key := e.oneSecond(t, rc, 0, j)
					var mu sync.Mutex
					var failedSeen bool
					stopWatch := make(chan struct{})
					go func() {
						for {
							select {
							case <-stopWatch:
								return
							case <-time.After(200 * time.Millisecond):
							}
							if s := storetest.QueryString(t, e.tdb.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", id); s == "failed" {
								mu.Lock()
								failedSeen = true
								mu.Unlock()
							}
						}
					}()
					e.start(t, wopts{workers: 1, at: killAt(notify.HookAfterMark, kills, nil)})
					waitFor(t, 3*time.Minute, "the job to finish", e.done(t, id))
					close(stopWatch)
					rows := e.rows(t, id)
					js := e.job(t, id)
					if part == "a" {
						want := []string{"unknown", "unknown", "unknown", "unknown", "unknown", "delivered"}
						if rc.count() != 1 || !equal(statuses(rows), want...) || js.status != "delivered" {
							t.Errorf("(a) %d requests, rows %v, job %+v; want 1 request, 5 unknown then delivered", rc.count(), statuses(rows), js)
						}
						for i, r := range rows {
							if r.attempt != int64(i+1) {
								t.Errorf("(a) row %d attempt %d", i, r.attempt)
							}
						}
						if k := rc.keys(); k[quotedKey(key)] != 1 {
							t.Errorf("(a) keys %v", k)
						}
					} else {
						var decision *row
						for i := range rows {
							if rows[i].attempt == 0 {
								decision = &rows[i]
							}
						}
						if rc.count() != 0 || js.status != "expired" || decision == nil || decision.status != "expired" ||
							(decision.reason != "retry-after beyond delivery lifetime" && decision.reason != "not sent within delivery lifetime") {
							t.Errorf("(b) %d requests, rows %+v, job %+v; want none sent and expired with a decision row", rc.count(), rows, js)
						}
					}
					mu.Lock()
					defer mu.Unlock()
					if failedSeen || js.status == "failed" {
						t.Error("the job was failed for an unknown outcome")
					}
				})
			}
		})
	}
}

// TestDeliveryBodyFrozen: a resend after a contact point change sends the stored bytes.
func TestDeliveryBodyFrozen(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, _ := e.oneSecond(t, rc, 5, notifytest.Job{Notification: notifytest.Fixture(3)})
			var a *running
			a = e.start(t, wopts{workers: 1, at: killAt(notify.HookAfterSend, 1, func() { a.kill() })})
			waitFor(t, 30*time.Second, "A's send", func() bool { return rc.count() == 1 })
			cp := e.cpOf(t, id)
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET name = 'renamed',
				integrations = jsonb_set(integrations, '{0,settings,maxAlerts}', '1') WHERE id = $1`, cp)
			e.start(t, wopts{})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			reqs := rc.all()
			if len(reqs) != 2 || !bytes.Equal(reqs[0].body, reqs[1].body) {
				t.Errorf("%d requests; want 2 with byte-equal bodies", len(reqs))
			}
			bodyFrozenTemplates(t, c)
		})
	}
}

// TestDeliveryLocalDeadline: a run whose claim has less than 3·timeout left before its local
// deadline releases the job without a send, a row or an attempt, and releases its values.
func TestDeliveryLocalDeadline(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, _ := e.oneSecond(t, rc, 5, notifytest.Job{})
			var mu sync.Mutex
			var plains []secrets.Plain
			calls := 0
			stopped := make(chan struct{})
			e.start(t, wopts{workers: 1, at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p != notify.HookBeforeCheck {
					return true
				}
				mu.Lock()
				calls++
				n := calls
				if n == 1 {
					plains = info.Plains
				}
				mu.Unlock()
				if n == 1 {
					time.Sleep(9500 * time.Millisecond)
					return true
				}
				if n == 2 {
					close(stopped)
				}
				return false // the second run ends before its check: the release is observed alone
			}})
			select {
			case <-stopped:
			case <-time.After(claimWait):
				t.Fatal("the job was not claimed again after the release")
			}
			j := e.job(t, id)
			if rc.count() != 0 || len(e.rows(t, id)) != 0 || j.attempt != 0 {
				t.Errorf("%d requests, %d rows, attempt %d; want none", rc.count(), len(e.rows(t, id)), j.attempt)
			}
			mu.Lock()
			defer mu.Unlock()
			if len(plains) == 0 || !errors.Is(plains[0].Use(func([]byte) error { return nil }), secrets.ErrUsed) {
				t.Error("the first run's values were not released")
			}
		})
	}
}

// TestDeliverySkipLocked: 200 jobs over 4 workers of 8 slots are each delivered once, with an
// attempt row for every HTTP request. A job is sent again only after an attempt that did not end
// delivered: on a loaded host a finalise can miss its 5 s budget (#711), and then the claim
// expires and the next claimer marks the attempt unknown and resends the same key (ADR-0074); a
// send can time out and be retried. Any other second send (two claims of one job at once, a
// resend below the mark) fails.
func TestDeliverySkipLocked(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			jobs := map[string]uuid.UUID{}
			for range 200 {
				id, key := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
				jobs[quotedKey(key)] = id
			}
			for range 4 {
				e.start(t, wopts{workers: 8})
			}
			waitFor(t, 4*time.Minute, "every job to finish", func() bool {
				return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE status = 'delivered'") == 200
			})
			k := rc.keys()
			if len(k) != 200 {
				t.Errorf("%d distinct keys, want 200", len(k))
			}
			resent := 0
			for key, n := range k {
				id, ok := jobs[key]
				if !ok {
					t.Errorf("key %s is no job's", key)
					continue
				}
				if n == 1 {
					continue
				}
				resent++
				// Every request has its own attempt row (a lost mark may have one without a request);
				// the last is the delivery, and each one before it is an attempt its claim lost
				// (unknown, class lost, counted in lost_resends) or a retried failure.
				rows, j := e.rows(t, id), e.job(t, id)
				ok = len(rows) >= n
				var lost int64
				for i, r := range rows {
					switch {
					case r.attempt != int64(i+1):
						ok = false
					case i == len(rows)-1:
						ok = ok && r.status == "delivered"
					case r.status == "unknown" && r.class == "lost":
						lost++
					default:
						ok = ok && r.status == "retrying"
					}
				}
				if !ok || lost != j.lost {
					t.Errorf("key %s sent %d times; rows %+v, lost_resends %d: want a row per request, each but the delivered last one lost or retrying", key, n, rows, j.lost)
					continue
				}
				// Why the claim was lost: the run's logged failure, if it logged one.
				var why [][]byte
				for _, l := range bytes.Split(e.logs.Bytes(), []byte("\n")) {
					if bytes.Contains(l, []byte(id.String())) && bytes.Contains(l, []byte(`"level":"ERROR"`)) {
						why = append(why, l)
					}
				}
				t.Logf("job %s sent %d times, rows %v: %s", id, n, statuses(rows), bytes.Join(why, []byte("; ")))
			}
			if resent > 0 {
				t.Logf("%d of 200 jobs sent again after an attempt not delivered", resent)
			}
		})
	}
}

// TestDeliveryTestJobNotResent: a test job whose outcome is unknown is not resent: it fails with
// "test outcome unknown".
func TestDeliveryTestJobNotResent(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, _ := e.oneSecond(t, rc, 0, notifytest.Job{Kind: "test"})
			var a *running
			a = e.start(t, wopts{workers: 1, at: killAt(notify.HookAfterSend, 1, func() { a.kill() })})
			waitFor(t, 30*time.Second, "A's send", func() bool { return rc.count() == 1 })
			e.start(t, wopts{})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			rows := e.rows(t, id)
			if j := e.job(t, id); rc.count() != 1 || !equal(statuses(rows), "unknown") || j.status != "failed" || j.lastErr != "test outcome unknown" {
				t.Errorf("%d requests, rows %v, job %+v; want 1, unknown, failed 'test outcome unknown'", rc.count(), statuses(rows), j)
			}
		})
	}
}

// TestDeliveryContactPointDeleted: a deleted contact point fails the job with no send and no row.
func TestDeliveryContactPointDeleted(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, _ := e.oneSecond(t, rc, 5, notifytest.Job{})
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET deleted_at = now() WHERE id = $1", e.cpOf(t, id))
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			if j := e.job(t, id); rc.count() != 0 || len(e.rows(t, id)) != 0 || j.status != "failed" || j.lastErr != "contact point deleted" {
				t.Errorf("%d requests, %d rows, job %+v; want none and failed 'contact point deleted'", rc.count(), len(e.rows(t, id)), j)
			}
		})
	}
}

// TestDeliveryUnknownPendingSurvivesCrash (review r1 #2): a claimant that converts an unknown
// outcome and dies before deciding leaves the decision pending in the job row; the next claimant
// honours it: a test job is failed, never resent, and the lost resend is counted once.
func TestDeliveryUnknownPendingSurvivesCrash(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, _ := e.oneSecond(t, rc, 0, notifytest.Job{Kind: "test"})
			var a *running
			a = e.start(t, wopts{workers: 1, at: killAt(notify.HookAfterSend, 1, func() { a.kill() })})
			waitFor(t, 30*time.Second, "A's send", func() bool { return rc.count() == 1 })
			var b *running
			b = e.start(t, wopts{workers: 1, at: killAt(notify.HookClaimed, 1, func() { b.kill() })})
			waitFor(t, claimWait, "B's claim and conversion", func() bool {
				rs := e.rows(t, id)
				return e.job(t, id).token == 2 && len(rs) == 1 && rs[0].status == "unknown"
			})
			if p := storetest.QueryString(t, e.tdb.SuperURL, "SELECT unknown_pending::text FROM delivery_jobs WHERE id = $1", id); p != "true" {
				t.Errorf("unknown_pending after B's claim = %s, want true", p)
			}
			b.stop()
			e.start(t, wopts{})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			j := e.job(t, id)
			if rc.count() != 1 || j.status != "failed" || j.lastErr != "test outcome unknown" || j.lost != 1 || !equal(statuses(e.rows(t, id)), "unknown") {
				t.Errorf("%d requests, job %s %q (lost %d), rows %v; want 1 request, failed 'test outcome unknown', lost_resends 1, one unknown row",
					rc.count(), j.status, j.lastErr, j.lost, statuses(e.rows(t, id)))
			}
			if p := storetest.QueryString(t, e.tdb.SuperURL, "SELECT unknown_pending::text FROM delivery_jobs WHERE id = $1", id); p != "false" {
				t.Errorf("unknown_pending after the decision = %s, want false", p)
			}
		})
	}
}

// TestDeliveryFinaliseReclaimOverlap (review r1 #5): a late finalise that holds its locks while
// another worker tries to reclaim the expired claim neither deadlocks nor loses its result: the
// finalise locks the job row before the attempt row, as the claim does, so the claim skips it.
func TestDeliveryFinaliseReclaimOverlap(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, _ := e.oneSecond(t, rc, 5, notifytest.Job{})
			inFinalise := make(chan struct{})
			var once sync.Once
			e.start(t, wopts{workers: 1, at: func(p notify.HookPoint, _ *notify.HookInfo) bool {
				switch p {
				case notify.HookAfterSend:
					time.Sleep(13500 * time.Millisecond) // past the 13 s claim
				case notify.HookFinalise:
					once.Do(func() {
						close(inFinalise)
						time.Sleep(3 * time.Second) // B claims while the locks are held
					})
				}
				return true
			}})
			select {
			case <-inFinalise:
			case <-time.After(claimWait):
				t.Fatal("A never reached its finalise")
			}
			e.start(t, wopts{})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			time.Sleep(time.Second)
			rows := e.rows(t, id)
			if j := e.job(t, id); rc.count() != 1 || j.status != "delivered" || j.lost != 0 || len(rows) != 1 || rows[0].status != "delivered" {
				t.Errorf("%d requests, job %s (lost %d), rows %v; want A's one delivered attempt", rc.count(), j.status, j.lost, statuses(rows))
			}
			if bytes.Contains(e.logs.Bytes(), []byte("alerting_delivery_finalise_failed")) {
				t.Error("a finalise failed (deadlock)")
			}
		})
	}
}

// TestTestJobExpiry (#600 §4, T16-028): a test job is never sent at or after its expires_at,
// its send is cancelled at expires_at, and no second test of the integration is admitted while
// its attempt row is in flight.
func TestTestJobExpiry(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name+"/claimed late", func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{TimeoutSeconds: 2, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notify.TestNotification("cp", "cp", time.Now()), Kind: "test",
				MaxAttempts: 1, TimeoutMs: 10000, Lifetime: time.Second})
			e.start(t, wopts{at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p == notify.HookClaimed && info.Job == id {
					time.Sleep(1500 * time.Millisecond)
				}
				return true
			}})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			if j := e.job(t, id); rc.count() != 0 || j.status != "expired" {
				t.Errorf("%d requests, job %s; want 0 and expired", rc.count(), j.status)
			}
		})
		for _, at := range []notify.HookPoint{notify.HookBeforeMark, notify.HookAfterMark} {
			t.Run(c.Name+"/"+map[notify.HookPoint]string{notify.HookBeforeMark: "mark", notify.HookAfterMark: "dispatch"}[at]+" delayed across expiry", func(t *testing.T) {
				t.Parallel()
				e := newEnv(t, c)
				rc := newReceiver(t, status(200))
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{TimeoutSeconds: 2, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notify.TestNotification("cp", "cp", time.Now()), Kind: "test",
					MaxAttempts: 1, TimeoutMs: 10000, Lifetime: time.Hour})
				a := e.anchorAtClaim(t, id, anchoredLifetime)
				e.start(t, wopts{at: func(p notify.HookPoint, info *notify.HookInfo) bool {
					a.at(p)
					if p == at && info.Job == id {
						a.before("the delayed step")
						time.Sleep(time.Until(a.expiry().Add(200 * time.Millisecond)))
					}
					return true
				}})
				waitFor(t, claimWait, "the job to finish", e.done(t, id))
				a.wasReached("the delayed step")
				rows := e.rows(t, id)
				// One expired row: the decision row of the unmarked job, or the marked attempt ended
				// expired.
				want := []string{"expired"}
				if j := e.job(t, id); rc.count() != 0 || j.status != "expired" || j.lastErr != "not sent within delivery lifetime" || !equal(statuses(rows), want...) {
					t.Errorf("%d requests, job %s %q, rows %v; want 0, expired, %v", rc.count(), j.status, j.lastErr, statuses(rows), want)
				}
				if at == notify.HookAfterMark && (len(rows) != 1 || rows[0].attempt != 1) {
					t.Errorf("rows %+v, want the attempt-1 row ended expired", rows)
				}
			})
		}
		t.Run(c.Name+"/mark blocked across expiry", func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{TimeoutSeconds: 2, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notify.TestNotification("cp", "cp", time.Now()), Kind: "test",
				MaxAttempts: 1, TimeoutMs: 10000, Lifetime: time.Hour})
			a := e.anchorAtClaim(t, id, anchoredLifetime)
			// Just before the mark, another transaction updates the job row and holds it until 1 s
			// past expires_at: the mark's statement starts before expiry and waits on the row.
			var once sync.Once
			e.start(t, wopts{at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				a.at(p)
				if p == notify.HookBeforeMark && info.Job == id {
					once.Do(func() {
						a.before("the mark")
						commit := storetest.InTx(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET last_error = last_error WHERE id = $1", id)
						time.AfterFunc(time.Until(a.expiry().Add(time.Second)), commit)
					})
				}
				return true
			}})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			a.wasReached("the mark")
			marks := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notification_deliveries WHERE job_id = $1 AND attempt >= 1", id)
			if j := e.job(t, id); rc.count() != 0 || j.status != "expired" || j.attempt != 0 || marks != 0 {
				t.Errorf("%d requests, job %s attempt %d, %d marks; want 0, expired, 0, 0", rc.count(), j.status, j.attempt, marks)
			}
		})
		t.Run(c.Name+"/mark ack lost", func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{TimeoutSeconds: 2, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notify.TestNotification("cp", "cp", time.Now()), Kind: "test",
				MaxAttempts: 1, TimeoutMs: 10000, Lifetime: time.Hour})
			a := e.anchorAtClaim(t, id, anchoredLifetime)
			// The worker's pool goes through a proxy; once the mark is written, every reply (the
			// mark's COMMIT acknowledgement first) is held until 1 s past expires_at, so the mark
			// commits but the worker's deadline passes first.
			px := newHoldProxy(t, e.tdb.AppURL)
			db, err := store.Open(itestCtx(t), px.url, 8)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			e.start(t, wopts{db: db, at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				a.at(p)
				if p == notify.HookInMark && info.Job == id {
					a.before("the mark")
					px.hold(a.expiry().Add(time.Second))
				}
				return true
			}})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			a.wasReached("the mark")
			rows := e.rows(t, id)
			inFlight := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notification_deliveries WHERE job_id = $1 AND status = 'in_flight'", id)
			if j := e.job(t, id); rc.count() != 0 || j.status != "expired" || inFlight != 0 || !equal(statuses(rows), "expired") {
				t.Errorf("%d requests, job %s, rows %v, %d in flight; want 0, expired, [expired], 0", rc.count(), j.status, statuses(rows), inFlight)
			}
			if len(rows) == 1 && rows[0].attempt != 1 {
				t.Errorf("row attempt %d, want the committed mark (attempt 1) closed expired", rows[0].attempt)
			}
		})
		t.Run(c.Name+"/mark connection dropped", func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{TimeoutSeconds: 2, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notify.TestNotification("cp", "cp", time.Now()), Kind: "test",
				MaxAttempts: 1, TimeoutMs: 10000, Lifetime: 10 * time.Second})
			// The worker's connections are dropped inside the mark transaction, long before
			// expires_at: the mark fails, nothing is sent, and the job is the mark's failure.
			px := newHoldProxy(t, e.tdb.AppURL)
			db, err := store.Open(itestCtx(t), px.url, 1) // one connection: the mark's is the one dropped
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			var once sync.Once
			e.start(t, wopts{workers: 1, db: db, at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p == notify.HookInMark && info.Job == id {
					once.Do(px.drop)
				}
				return true
			}})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			inFlight := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notification_deliveries WHERE job_id = $1 AND status = 'in_flight'", id)
			j := e.job(t, id)
			if rc.count() != 0 || j.status != "failed" || j.lastErr != "mark failed" || inFlight != 0 {
				t.Errorf("%d requests, job %s %q, %d in flight; want 0, failed \"mark failed\", 0", rc.count(), j.status, j.lastErr, inFlight)
			}
			if r := notify.TestReason(j.lastErr); r != "internal" {
				t.Errorf("reason %q, want internal (never expired before expires_at)", r)
			}
			for _, row := range e.rows(t, id) {
				if row.status != "failed" || row.class != "internal" {
					t.Errorf("row %+v, want a committed mark closed failed, class internal", row)
				}
			}
		})
		t.Run(c.Name+"/send cut at expiry", func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			var mu sync.Mutex
			var cancelled time.Time
			// The receiver never answers: the request ends only when the worker cuts it (#711).
			stop := make(chan struct{})
			rc := newReceiver(t, func(_ int, w http.ResponseWriter, r *http.Request) {
				select {
				case <-r.Context().Done():
					mu.Lock()
					if cancelled.IsZero() {
						cancelled = time.Now()
					}
					mu.Unlock()
				case <-stop:
				}
			})
			t.Cleanup(func() { close(stop) })
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{TimeoutSeconds: 2, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			uid := storetest.QueryString(t, e.tdb.SuperURL, "SELECT uid FROM contact_points WHERE id = $1", cp)
			// The job's timeout is longer than its lifetime: the send's deadline is its expiry.
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notify.TestNotification(uid, uid, time.Now()), Kind: "test",
				MaxAttempts: 1, TimeoutMs: 30000, Lifetime: time.Hour})
			a := e.anchorAtClaim(t, id, anchoredLifetime)
			svc := contacts.New(e.db, e.sec, e.logger, true, nil)
			rcx := &core.RequestCtx{Org: e.org, Actor: core.LocalActor()}
			// ErrTestTimeout (the API's own deadline passed before it could enqueue, on a loaded
			// host) decides nothing about admission: the test is asked again.
			testSend := func() error {
				var err error
				for range 5 {
					if _, err = svc.TestIntegration(itestCtx(t), rcx, uid, "hook"); !errors.Is(err, core.ErrTestTimeout) {
						break
					}
				}
				return err
			}
			running := func(what string) {
				t.Helper()
				err := testSend()
				var ce *core.ContactPointConflictError
				if !errors.As(err, &ce) || ce.Reason != core.ConflictTestRunning {
					t.Errorf("%s: second test = %v, want test_running", what, err)
				}
			}
			running("before the send")
			// The first run's finalise is held until released, so its attempt row stays in flight
			// past expires_at. The claim's local anchor and commit bound where the worker's local
			// expiry can lie; the send's deadline is read once the send has returned.
			release := make(chan struct{})
			var local, claimed, beforeSend, deadline, ctxDeadline, ended time.Time
			var ctxErr error
			// The notifier's own view: the deadline of the context the send actually ran under, and
			// why that context ended, read inside the notifier once the send returned.
			observeSend(t, id, func(ctx context.Context, _ error) {
				dl, _ := ctx.Deadline()
				mu.Lock()
				ctxDeadline, ctxErr, ended = dl, ctx.Err(), time.Now()
				mu.Unlock()
			})
			e.start(t, wopts{at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				a.at(p)
				if info == nil || info.Job != id {
					return true
				}
				switch p {
				case notify.HookClaimed:
					mu.Lock()
					local, claimed = info.Local, time.Now()
					mu.Unlock()
				case notify.HookBeforeSend:
					a.before("the send")
					mu.Lock()
					beforeSend = time.Now()
					mu.Unlock()
				case notify.HookAfterSend:
					mu.Lock()
					deadline = info.SendDeadline
					mu.Unlock()
					<-release
				}
				return true
			}})
			inFlight := func() bool {
				return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notification_deliveries WHERE job_id = $1 AND status = 'in_flight'", id) == 1
			}
			waitFor(t, claimWait, "the send to start", inFlight)
			exp := a.expiry()
			waitFor(t, time.Until(exp)+claimWait, "expires_at to pass", func() bool { return time.Now().After(exp.Add(100 * time.Millisecond)) })
			if !inFlight() {
				t.Fatal("the attempt row left in_flight while its finalise was held")
			}
			running("past expires_at, in flight")
			// The cut reaches the receiver while the run is still held after its send: the send's
			// own end closed the request, not a later finalise, drain or shutdown.
			waitFor(t, claimWait, "the receiver to see the cut", func() bool {
				mu.Lock()
				defer mu.Unlock()
				return !cancelled.IsZero()
			})
			close(release)
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			a.wasReached("the send")
			mu.Lock()
			at, dl, sent := cancelled, deadline, beforeSend
			cdl, cerr, end := ctxDeadline, ctxErr, ended
			rtt := claimed.Sub(local)
			mu.Unlock()
			// The send's deadline is the worker's local expiry: never after expires_at, and earlier
			// by at most the claim statement's round trip (the anchor is taken before it is sent,
			// its clock_timestamp() is read before the claim commits). The request is cut at that
			// deadline, never before it; how late the receiver sees the cut depends on the host.
			switch {
			case dl.IsZero() || local.IsZero():
				t.Errorf("send deadline %v, claim anchor %v: the hooks never saw the send", dl, local)
			case dl.After(exp.Add(clockRes)):
				t.Errorf("send deadline %v after expires_at", dl.Sub(exp))
			case dl.Before(exp.Add(-rtt - clockRes)):
				t.Errorf("send deadline %v before expires_at, more than the claim round trip %v", exp.Sub(dl), rtt)
			}
			// The notifier ran under exactly that deadline, and its send ended because the context
			// expired, not because of a transport timeout or an answer.
			if !cdl.Equal(dl) {
				t.Errorf("the notifier's context deadline %v, want the send deadline %v", cdl, dl)
			}
			if !errors.Is(cerr, context.DeadlineExceeded) {
				t.Errorf("the send's context ended with %v, want %v", cerr, context.DeadlineExceeded)
			}
			// The cut comes from that deadline (#711: ordering, no wall-clock window): the receiver
			// sees it and the send returns at or after the deadline, and before the job's own
			// timeout (30 s from the send's start, later than the expiry) could have ended it; the
			// receiver never answers, so nothing else ends the request.
			timeoutAt := sent.Add(30 * time.Second)
			switch {
			case at.IsZero() || sent.IsZero():
				t.Errorf("request cut at %v, send started by %v: the cut or the send was never seen", at, sent)
			case at.Before(dl.Add(-clockRes)):
				t.Errorf("request cut %v before its deadline", dl.Sub(at))
			case !at.Before(timeoutAt):
				t.Errorf("request cut %v after its deadline, at or past the job's own timeout", at.Sub(dl))
			}
			switch {
			case end.IsZero():
				t.Error("the send never returned")
			case end.Before(dl.Add(-clockRes)):
				t.Errorf("the send returned %v before its deadline", dl.Sub(end))
			case !end.Before(timeoutAt):
				t.Errorf("the send returned %v after its deadline, at or past the job's own timeout", end.Sub(dl))
			}
			// A test after the attempt ended is admitted.
			if err := testSend(); err != nil {
				t.Errorf("a test after the attempt ended: %v", err)
			}
		})
	}
}

// TestTestJobClaimWait (#600 review r5): the wait for a connection before the claim is not charged
// against a test job's lifetime. The worker's only connection is held from the start of a claim
// pass (before its t0) for claimHold, longer than the time the job has left after it; at the
// release, expires_at is anchored anchoredLifetime ahead (#711: the steps after the claim get the
// same budget as the other expiry tests, whatever the host's load). Charged, the job would have
// expired before its claim; it is sent and delivered.
func TestTestJobClaimWait(t *testing.T) {
	t.Parallel()
	const claimHold = anchoredLifetime + 5*time.Second
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{TimeoutSeconds: 2, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			db, err := store.Open(itestCtx(t), e.tdb.AppURL, 1)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			var armed atomic.Bool
			var holdOnce sync.Once
			var mu sync.Mutex
			var job uuid.UUID
			var holdStart, released, local time.Time
			var exp float64
			holding := make(chan struct{})
			e.start(t, wopts{workers: 1, db: db, at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				switch {
				case p == notify.HookClaimStart && armed.Load():
					// The first claim pass after the job is queued: its claim waits for the held
					// connection, and its t0 is taken after this hook returns.
					holdOnce.Do(func() {
						held := make(chan struct{})
						go func() {
							_ = db.Tx(context.Background(), e.org, func(context.Context, *store.OrgTx) error {
								close(held)
								time.Sleep(claimHold)
								mu.Lock()
								id := job
								mu.Unlock()
								v := storetest.QueryString(t, e.tdb.SuperURL, `UPDATE delivery_jobs SET expires_at = clock_timestamp() + make_interval(secs => $2)
									WHERE id = $1 RETURNING extract(epoch FROM expires_at)::text`, id, anchoredLifetime.Seconds())
								f, err := strconv.ParseFloat(v, 64)
								if err != nil {
									t.Errorf("anchored expires_at %q: %v", v, err)
								}
								mu.Lock()
								exp, released = f, time.Now()
								mu.Unlock()
								return nil
							})
						}()
						<-held
						mu.Lock()
						holdStart = time.Now()
						mu.Unlock()
						close(holding)
					})
				case p == notify.HookClaimed:
					mu.Lock()
					if info.Job == job {
						local = info.Local
					}
					mu.Unlock()
				}
				return true
			}})
			// A first job warms the organisation's keys and the worker's organisation cache.
			warm, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			waitFor(t, 30*time.Second, "the warm-up job", e.done(t, warm))
			// The job is queued once the connection is held: every claim statement after that,
			// the held pass's first, waits for the release. Its lifetime outlasts the hold; the
			// release anchors it.
			armed.Store(true)
			select {
			case <-holding:
			case <-time.After(claimWait):
				t.Fatal("no claim pass started after the warm-up")
			}
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notify.TestNotification("cp", "cp", time.Now()), Kind: "test",
				MaxAttempts: 1, TimeoutMs: 10000, Lifetime: time.Hour})
			mu.Lock()
			job = id
			mu.Unlock()
			waitFor(t, claimWait+claimHold, "the job to finish", e.done(t, id))
			mu.Lock()
			hs, rel, loc, ex := holdStart, released, local, time.Unix(0, int64(exp*1e9))
			mu.Unlock()
			// Preconditions: the claim came after the release, and its wait (from at most holdStart)
			// is longer than the job's time left after it, so a charged wait would have expired it.
			if hs.IsZero() || rel.IsZero() || loc.IsZero() || loc.Before(rel) {
				t.Fatalf("precondition: hold %v, release %v, claim %v: want the job claimed after the release", hs, rel, loc)
			}
			if wait, left := loc.Sub(hs), ex.Sub(loc); wait <= left {
				t.Errorf("precondition: claim wait %v, time left after the claim %v: want the wait longer", wait, left)
			}
			if j := e.job(t, id); j.status != "delivered" || rc.count() != 2 {
				t.Errorf("job %s %q, %d requests; want delivered and one request besides the warm-up", j.status, j.lastErr, rc.count())
			}
		})
	}
}
