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

// attemptSend is one webhook send of a job: its attempt, its span, and the requests with the job's
// key the receiver recorded during it.
type attemptSend struct {
	attempt    int64
	start, end time.Time
	requests   int
}

// TestDeliverySkipLocked: 200 jobs over 4 workers of 8 slots are each delivered, and every request
// is matched to the attempt that sent it (#711): no attempt sends more than one request, no two
// sends carry the same attempt or overlap, and every request comes from a send. A job is sent
// again only after an attempt that did not end delivered: on a loaded host a finalise can miss
// its 5 s budget, and then the claim expires and the next claimer marks the attempt unknown and
// resends the same key (ADR-0074); a send can time out and be retried. A mark whose send never
// started leaves a row without a request.
func TestDeliverySkipLocked(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			jobs := map[string]uuid.UUID{}
			var mu sync.Mutex
			sends := map[uuid.UUID][]attemptSend{}
			for range 200 {
				id, key := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
				k := quotedKey(key)
				jobs[k] = id
				observeSends(t, id, &sendObserver{
					before: func(dc *notify.DeliveryCtx) any {
						return attemptSend{attempt: dc.Attempt, start: time.Now(), requests: rc.keyCount(k)}
					},
					after: func(_ context.Context, _ *notify.DeliveryCtx, state any, _ error, _ time.Time) {
						s := state.(attemptSend)
						s.end, s.requests = time.Now(), rc.keyCount(k)-s.requests
						mu.Lock()
						sends[id] = append(sends[id], s)
						mu.Unlock()
					},
				})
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
			// Every job's attempt rows and lost_resends, in two queries.
			type attemptRow struct {
				attempt       int64
				status, class string
			}
			rowsOf := map[uuid.UUID][]attemptRow{}
			for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, `SELECT job_id::text, attempt::text, status, coalesce(error_class, 'NULL')
				FROM notification_deliveries WHERE job_id IS NOT NULL ORDER BY job_id, attempt, at`) {
				a, _ := strconv.ParseInt(r[1], 10, 64)
				rowsOf[uuid.MustParse(r[0])] = append(rowsOf[uuid.MustParse(r[0])], attemptRow{attempt: a, status: r[2], class: r[3]})
			}
			lostOf := map[uuid.UUID]int64{}
			for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT id::text, lost_resends::text FROM delivery_jobs") {
				lostOf[uuid.MustParse(r[0])], _ = strconv.ParseInt(r[1], 10, 64)
			}
			mu.Lock()
			defer mu.Unlock()
			resent := 0
			for key, n := range k {
				id, ok := jobs[key]
				if !ok {
					t.Errorf("key %s is no job's", key)
					continue
				}
				// Each request is one send's: every send recorded at most one request, at most one
				// send carries each attempt, sends of the job never overlap (so a request is counted
				// in the send it arrived during), and there are no more requests than sends.
				ss := sends[id]
				slices.SortFunc(ss, func(a, b attemptSend) int { return a.start.Compare(b.start) })
				attempts := map[int64]bool{}
				for i, s := range ss {
					switch {
					case s.requests > 1:
						t.Errorf("key %s: attempt %d sent %d requests, want at most 1", key, s.attempt, s.requests)
					case attempts[s.attempt]:
						t.Errorf("key %s: attempt %d sent twice", key, s.attempt)
					case i > 0 && s.start.Before(ss[i-1].end):
						t.Errorf("key %s: attempt %d sent while attempt %d was still sending", key, s.attempt, ss[i-1].attempt)
					}
					attempts[s.attempt] = true
				}
				if n > len(ss) {
					t.Errorf("key %s: %d requests from %d sends, want at most one per send", key, n, len(ss))
				}
				// Each send's attempt has its row; the last row is the delivery, and each one before
				// it is an attempt its claim lost (unknown, class lost, counted in lost_resends) or
				// a retried failure.
				rows, jlost := rowsOf[id], lostOf[id]
				rowOf := map[int64]bool{}
				ok = true
				var lost int64
				for i, r := range rows {
					rowOf[r.attempt] = true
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
				for a := range attempts {
					ok = ok && rowOf[a]
				}
				if !ok || lost != jlost {
					t.Errorf("key %s: %d requests, sends %+v, rows %+v, lost_resends %d: want a row per send, each but the delivered last one lost or retrying",
						key, n, ss, rows, jlost)
					continue
				}
				if n == 1 {
					continue
				}
				resent++
				// Why the earlier attempt did not end delivered: the run's logged failure, if any.
				var why [][]byte
				for _, l := range bytes.Split(e.logs.Bytes(), []byte("\n")) {
					if bytes.Contains(l, []byte(id.String())) && bytes.Contains(l, []byte(`"level":"ERROR"`)) {
						why = append(why, l)
					}
				}
				t.Logf("job %s sent %d times, rows %+v: %s", id, n, rows, bytes.Join(why, []byte("; ")))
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

// TestDeliveryFinaliseBudget (#716): the finalise after a send runs to the claim's local
// deadline, not a flat 5 s. A finalise held inside its transaction past 5 s, well within the
// claim, commits: one request, one delivered row, no lost resend, and the commit is counted as
// extended. A finalise held until Postgres reports the claim expired is refused, and the next
// claim marks the attempt unknown (lost) and resends the same key and body, exactly as a crash
// after the send does (TestDeliveryClaimExpiryResends).
func TestDeliveryFinaliseBudget(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name+"/past 5 s within the claim", func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			// A 5 s timeout: a 25 s claim, so a finalise reached within a few seconds of the claim
			// has far more than 6 s left on any host.
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, TimeoutSeconds: 5, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), TimeoutMs: 5000, MaxAttempts: 6})
			var mu sync.Mutex
			var left time.Duration
			var held bool
			a := e.start(t, wopts{workers: 1, at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p != notify.HookFinalise || info == nil || info.Job != id {
					return true
				}
				mu.Lock()
				first := !held
				held = true
				mu.Unlock()
				if first {
					entered := time.Now()
					mu.Lock()
					left = time.Until(info.FinaliseDeadline)
					mu.Unlock()
					time.Sleep(time.Until(entered.Add(notify.FinaliseLimit + 500*time.Millisecond)))
				}
				return true
			}})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			mu.Lock()
			l := left
			mu.Unlock()
			if l < notify.FinaliseLimit+time.Second {
				t.Fatalf("the finalise had %v left at its hook, want more than %v (a budget to the claim's deadline)", l, notify.FinaliseLimit+time.Second)
			}
			rows := e.rows(t, id)
			if j := e.job(t, id); rc.count() != 1 || j.status != "delivered" || j.lost != 0 || !equal(statuses(rows), "delivered") {
				t.Errorf("%d requests, job %s (lost %d), rows %v; want one delivered attempt, no resend", rc.count(), j.status, j.lost, statuses(rows))
			}
			if bytes.Contains(e.logs.Bytes(), []byte("alerting_delivery_finalise_failed")) {
				t.Error("the finalise failed")
			}
			if got := metric(t, a.reg, "dash_alerting_delivery_finalise_extended_total", nil); got != 1 {
				t.Errorf("dash_alerting_delivery_finalise_extended_total = %v, want 1", got)
			}
			if got := metric(t, a.reg, "dash_alerting_delivery_claims_expired_total", nil); got != 0 {
				t.Errorf("dash_alerting_delivery_claims_expired_total = %v, want 0", got)
			}
		})
		// Review r1: a finalise that starts after Postgres reports the claim expired, before any
		// reclaim, runs on the old 5 s floor. Its token still matches, so it records its outcome
		// and decides the job (ADR-0074 §3, T16-038: the token fences the finalise), exactly as
		// before #716: one request, no resend. Its commit is not counted as extended.
		t.Run(c.Name+"/after the claim, before a reclaim", func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, _ := e.oneSecond(t, rc, 5, notifytest.Job{})
			var once sync.Once
			var mu sync.Mutex
			var expired bool
			var deadline, resumed time.Time
			a := e.start(t, wopts{workers: 1, at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				if info == nil || info.Job != id {
					return true
				}
				switch p {
				case notify.HookAfterSend:
					once.Do(func() {
						// The one worker's one slot is this run: nothing reclaims the job meanwhile.
						end := time.Now().Add(claimWait)
						ok := false
						for !ok && time.Now().Before(end) {
							ok = storetest.QueryString(t, e.tdb.SuperURL,
								"SELECT (claim_expires_at <= clock_timestamp())::text FROM delivery_jobs WHERE id = $1", id) == "true"
							if !ok {
								time.Sleep(50 * time.Millisecond)
							}
						}
						mu.Lock()
						expired, resumed = ok, time.Now()
						mu.Unlock()
					})
				case notify.HookFinalise:
					mu.Lock()
					deadline = info.FinaliseDeadline
					mu.Unlock()
				}
				return true
			}})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			mu.Lock()
			exp, dl, at := expired, deadline, resumed
			mu.Unlock()
			if !exp {
				t.Fatal("the claim never expired while the run was held")
			}
			if d := dl.Sub(at); d < notify.FinaliseLimit {
				t.Errorf("the late finalise's budget %v, want at least the %v floor", d, notify.FinaliseLimit)
			}
			rows := e.rows(t, id)
			if j := e.job(t, id); rc.count() != 1 || j.status != "delivered" || j.lost != 0 || !equal(statuses(rows), "delivered") {
				t.Errorf("%d requests, job %s (lost %d), rows %v; want the one delivered attempt, no resend", rc.count(), j.status, j.lost, statuses(rows))
			}
			if got := metric(t, a.reg, "dash_alerting_delivery_finalise_extended_total", nil); got != 0 {
				t.Errorf("dash_alerting_delivery_finalise_extended_total = %v, want 0", got)
			}
			if got := metric(t, a.reg, "dash_alerting_delivery_claims_expired_total", nil); got != 0 {
				t.Errorf("dash_alerting_delivery_claims_expired_total = %v, want 0", got)
			}
		})
		t.Run(c.Name+"/past the claim", func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			id, key := e.oneSecond(t, rc, 5, notifytest.Job{})
			var once sync.Once
			var mu sync.Mutex
			var deadline time.Time
			var expired bool
			a := e.start(t, wopts{workers: 1, at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p != notify.HookFinalise || info == nil || info.Job != id {
					return true
				}
				once.Do(func() {
					// Held, with the job and attempt rows locked, until Postgres itself reports the
					// claim expired: no local arithmetic decides "past the claim". (A plain read is
					// not blocked by the row locks.)
					end := time.Now().Add(claimWait)
					ok := false
					for !ok && time.Now().Before(end) {
						ok = storetest.QueryString(t, e.tdb.SuperURL,
							"SELECT (claim_expires_at <= clock_timestamp())::text FROM delivery_jobs WHERE id = $1", id) == "true"
						if !ok {
							time.Sleep(50 * time.Millisecond)
						}
					}
					mu.Lock()
					deadline, expired = info.FinaliseDeadline, ok
					mu.Unlock()
				})
				return true
			}})
			waitFor(t, claimWait, "the job to finish", e.done(t, id))
			mu.Lock()
			dl, exp := deadline, expired
			mu.Unlock()
			if !exp {
				t.Fatal("the claim never expired while the finalise was held")
			}
			reqs := rc.all()
			if len(reqs) != 2 || !bytes.Equal(reqs[0].body, reqs[1].body) || reqs[0].header.Get("Idempotency-Key") != quotedKey(key) ||
				reqs[1].header.Get("Idempotency-Key") != quotedKey(key) {
				t.Errorf("%d requests; want 2 with the job key and equal bodies", len(reqs))
			}
			rows := e.rows(t, id)
			if len(rows) != 2 || rows[0].attempt != 1 || rows[0].status != "unknown" || rows[0].class != "lost" || rows[1].attempt != 2 || rows[1].status != "delivered" {
				t.Errorf("rows %+v, want attempt 1 unknown (lost), attempt 2 delivered", rows)
			}
			if j := e.job(t, id); j.lost != 1 || j.status != "delivered" {
				t.Errorf("job %+v, want delivered with lost_resends 1", j)
			}
			if !bytes.Contains(e.logs.Bytes(), []byte("alerting_delivery_finalise_failed")) {
				t.Error("the held finalise was not refused")
			}
			if got := metric(t, a.reg, "dash_alerting_delivery_claims_expired_total", map[string]string{"marked": "true"}); got != 1 {
				t.Errorf("dash_alerting_delivery_claims_expired_total{marked=true} = %v, want 1", got)
			}
			if got := metric(t, a.reg, "dash_alerting_delivery_finalise_extended_total", nil); got != 0 {
				t.Errorf("dash_alerting_delivery_finalise_extended_total = %v, want 0", got)
			}
			if dl.IsZero() {
				t.Error("the finalise hook saw no FinaliseDeadline")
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
			rcx := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), Principal: core.LocalPrincipal}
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
			var local, claimed, beforeSend, deadline, ctxDeadline, ctxDone, ended time.Time
			var ctxErr error
			// The notifier's own view: the deadline of the context the send actually ran under, when
			// its Done fired in process, and why it ended, read inside the notifier once the send
			// returned.
			observeSends(t, id, &sendObserver{after: func(ctx context.Context, _ *notify.DeliveryCtx, _ any, _ error, doneAt time.Time) {
				dl, _ := ctx.Deadline()
				mu.Lock()
				ctxDeadline, ctxErr, ctxDone, ended = dl, ctx.Err(), doneAt, time.Now()
				mu.Unlock()
			}})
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
			cdl, cerr, done, end := ctxDeadline, ctxErr, ctxDone, ended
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
			// The cut comes from that deadline: the context's Done fires at or after it (in process),
			// and the transport acts on it at once: the send returns within cancelReturn of Done
			// (#711: measured from Done, not from the deadline, so a late timer on a loaded host is
			// not charged; a transport that ignores the cancellation for seconds fails). The
			// receiver never answers, so nothing else ends the request: it sees the cut at or after
			// the deadline, and before the job's own 30 s timeout could have ended it.
			const cancelReturn = 2 * time.Second
			switch {
			case done.IsZero():
				t.Error("the send's context Done never fired before the send returned")
			case done.Before(dl.Add(-clockRes)):
				t.Errorf("the send's context Done fired %v before its deadline", dl.Sub(done))
			case end.IsZero() || end.Before(done):
				t.Errorf("the send returned at %v, Done fired at %v: want the return after Done", end, done)
			case end.Sub(done) > cancelReturn:
				t.Errorf("the send returned %v after its context's Done, want within %v", end.Sub(done), cancelReturn)
			}
			switch {
			case at.IsZero() || sent.IsZero():
				t.Errorf("request cut at %v, send started by %v: the cut or the send was never seen", at, sent)
			case at.Before(dl.Add(-clockRes)):
				t.Errorf("request cut %v before its deadline", dl.Sub(at))
			case !at.Before(sent.Add(30 * time.Second)):
				t.Errorf("request cut %v after its deadline, at or past the job's own timeout", at.Sub(dl))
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
// pass (before its t0) for claimHold, inside the pass's 10 s claim timeout; at the release,
// expires_at is anchored waitLifetime ahead (#711), less than the hold, so the pass that claims
// the job waited longer than the job has left after its claim. Charged, the job would have
// expired before its claim; it is sent and delivered.
func TestTestJobClaimWait(t *testing.T) {
	t.Parallel()
	const claimHold, waitLifetime = 8 * time.Second, 6 * time.Second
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
			// passes counts the claim passes from the held one on; claimedIn is the count when the
			// job was claimed (1: by the held pass itself).
			var passes, claimedIn int
			holding := make(chan struct{})
			e.start(t, wopts{workers: 1, db: db, at: func(p notify.HookPoint, info *notify.HookInfo) bool {
				if p == notify.HookClaimStart && armed.Load() {
					mu.Lock()
					passes++
					mu.Unlock()
				}
				switch {
				case p == notify.HookClaimStart && armed.Load():
					// The first claim pass after the job is queued: its claim waits for the held
					// connection, and its t0 is taken after this hook returns.
					holdOnce.Do(func() {
						held := make(chan struct{})
						go func() {
							_ = db.Tx(context.Background(), e.org, func(context.Context, *store.OrgTx) error {
								start := time.Now()
								close(held)
								time.Sleep(time.Until(start.Add(claimHold)))
								mu.Lock()
								id := job
								mu.Unlock()
								v := storetest.QueryString(t, e.tdb.SuperURL, `UPDATE delivery_jobs SET expires_at = clock_timestamp() + make_interval(secs => $2)
									WHERE id = $1 RETURNING extract(epoch FROM expires_at)::text`, id, waitLifetime.Seconds())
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
						local, claimedIn = info.Local, passes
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
			hs, rel, loc, ex, in := holdStart, released, local, time.Unix(0, int64(exp*1e9)), claimedIn
			mu.Unlock()
			// Preconditions: the held pass itself claimed the job (its claim did not time out), after
			// the release, and that pass's wait (from its claim-start hook, just before its t0) is
			// longer than the job's time left after the claim, so a charged wait would have expired it.
			if hs.IsZero() || rel.IsZero() || loc.IsZero() || loc.Before(rel) {
				t.Fatalf("precondition: hold %v, release %v, claim %v: want the job claimed after the release", hs, rel, loc)
			}
			if in != 1 {
				t.Fatalf("precondition: the job was claimed in claim pass %d after the hold, want the held pass (1)", in)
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
