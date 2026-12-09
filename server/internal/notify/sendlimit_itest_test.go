//go:build itest

package notify_test

import (
	"context"
	"net/http"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The send log's itests (#633 §4.4): every attempt of a job takes a token of its integration's
// send log (and its host's) in the mark transaction, or is held until the next one. The plan's
// 60-second interval is scaled to lw (the send log runs on the Postgres clock).

// lw is the send-log itests' interval: the plan's 60 s.
const lw = 3 * time.Second

// lwSlack is the tolerance of a window check on arrival times.
const lwSlack = 300 * time.Millisecond

// limitedCP seeds a webhook contact point to rc limited to count per lw, with the limits active.
func (e *env) limitedCP(t *testing.T, rc *receiver, count int) uuid.UUID {
	t.Helper()
	cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 3, Hook: notifytest.Hook{URL: rc.URL}})
	storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET delivery = delivery || jsonb_build_object('rateLimit',
		jsonb_build_object('count', $2::int, 'intervalSeconds', $3::int)) WHERE id = $1`, cp, count, int(lw/time.Second))
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_activation SET state = 'active', since = now(), last_noncapable_at = NULL")
	return cp
}

// arrivals are the receiver's request times, sorted.
func arrivals(rc *receiver) []time.Time {
	var out []time.Time
	for _, r := range rc.all() {
		out = append(out, r.at)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Before(out[j]) })
	return out
}

// perWindow reports whether no window of lw − lwSlack holds more than k arrivals.
func perWindow(at []time.Time, k int) bool {
	for i := range at {
		n := 0
		for j := i; j < len(at) && at[j].Sub(at[i]) < lw-lwSlack; j++ {
			n++
		}
		if n > k {
			return false
		}
	}
	return true
}

// TestSendLogDelayed: at 2 per lw, two jobs enqueued at T and two at T+lw+ε while no worker runs
// are sent two at the worker's start and two a lw later; the held two wait "waiting for a send
// token" with their attempt count unchanged.
func TestSendLogDelayed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusOK))
			cp := e.limitedCP(t, rc, 2)
			var ids []uuid.UUID
			for range 2 {
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
				ids = append(ids, id)
			}
			time.Sleep(lw + 200*time.Millisecond)
			for range 2 {
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
				ids = append(ids, id)
			}
			start := time.Now()
			e.start(t, wopts{})
			waitFor(t, 5*time.Second, "two sends", func() bool { return rc.count() >= 2 })
			waitFor(t, 5*time.Second, "two jobs held waiting for a send token with no attempt", func() bool {
				return storetest.QueryInt(t, e.tdb.SuperURL, `SELECT count(*) FROM delivery_jobs WHERE last_error = 'waiting for a send token' AND attempt = 0
					AND done_at IS NULL`) == 2
			})
			waitFor(t, 15*time.Second, "four sends", func() bool { return rc.count() == 4 })
			at := arrivals(rc)
			if at[1].Sub(start) > time.Second || at[2].Sub(start) < lw-lwSlack {
				t.Errorf("sends at %v, %v, %v, %v after the start; want two at once and two a lw later",
					at[0].Sub(start), at[1].Sub(start), at[2].Sub(start), at[3].Sub(start))
			}
			for _, id := range ids {
				waitFor(t, 5*time.Second, "delivered", e.done(t, id))
			}
		})
	}
}

// TestSendLogRetries: at 2 per lw, A's first attempt (500) and its retry take both tokens; B, due
// just after, waits a lw.
func TestSendLogRetries(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newReceiver(t, codes(http.StatusInternalServerError, http.StatusOK))
			cp := e.limitedCP(t, rc, 2)
			e.start(t, wopts{})
			a, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			waitFor(t, 5*time.Second, "A delivered", e.done(t, a))
			b, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			waitFor(t, 15*time.Second, "B delivered", e.done(t, b))
			at := arrivals(rc)
			if len(at) != 3 || at[2].Sub(at[0]) < lw-lwSlack || !perWindow(at, 2) {
				t.Errorf("arrivals %v, want A, its retry, then B a lw after A", at)
			}
		})
	}
}

// TestSendLogTwoWorkers: two workers share the send log of 1 per lw over three jobs: at most one
// per lw, all delivered, no deadlock.
func TestSendLogTwoWorkers(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusOK))
			cp := e.limitedCP(t, rc, 1)
			e.start(t, wopts{})
			e.start(t, wopts{})
			var ids []uuid.UUID
			for range 3 {
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
				ids = append(ids, id)
			}
			for _, id := range ids {
				waitFor(t, 20*time.Second, "delivered", e.done(t, id))
			}
			if at := arrivals(rc); len(at) != 3 || !perWindow(at, 1) {
				t.Errorf("arrivals %v, want 3, at most one per lw", at)
			}
		})
	}
}

// barrier releases its waiters once n have arrived.
type barrier struct {
	mu   sync.Mutex
	n    int
	open chan struct{}
}

func (b *barrier) wait() {
	b.mu.Lock()
	b.n--
	if b.n == 0 {
		close(b.open)
	}
	b.mu.Unlock()
	select {
	case <-b.open:
	case <-time.After(10 * time.Second):
	}
}

// TestBucketFirstUse and TestBucketAfterPrune (r3: first use): two workers marking at once on a
// bucket with no row yet send exactly one job; a row pruned between one worker's insert and its
// locking read is created again: exactly one send, no deadlock, and the row holds one entry.
func TestBucketFirstUse(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusOK))
			cp := e.limitedCP(t, rc, 1)
			b := &barrier{n: 2, open: make(chan struct{})}
			at := func(p notify.HookPoint, _ *notify.HookInfo) bool {
				if p == notify.HookBuckets {
					b.wait()
				}
				return true
			}
			e.start(t, wopts{at: at})
			e.start(t, wopts{at: at})
			for range 2 {
				notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			}
			waitFor(t, 10*time.Second, "one send", func() bool { return rc.count() >= 1 })
			time.Sleep(lw / 2)
			if n := rc.count(); n != 1 {
				t.Errorf("%d sends within half a lw, want exactly 1", n)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notify_rate_buckets WHERE bucket LIKE 's:%'"); n != 1 {
				t.Errorf("send-log rows %d, want 1", n)
			}
		})
	}
}

func TestBucketAfterPrune(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusOK))
			cp := e.limitedCP(t, rc, 1)
			e.start(t, wopts{})
			first, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			waitFor(t, 5*time.Second, "the first send", e.done(t, first))
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE notify_rate_buckets SET updated_at = now() - interval '25 hours',
				sent_at = ARRAY[now() - interval '25 hours']`)
			var once sync.Once
			store.SetBucketHook(func() {
				once.Do(func() {
					var n int64
					err := e.db.Tx(context.Background(), e.org, func(ctx context.Context, tx *store.OrgTx) error {
						var err error
						n, _, err = tx.PruneDigests(ctx, time.Now())
						return err
					})
					if err != nil || n != 1 {
						t.Errorf("prune between the insert and the lock: %d rows, %v", n, err)
					}
				})
			})
			t.Cleanup(func() { store.SetBucketHook(nil) })
			second, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			waitFor(t, 5*time.Second, "the second send", e.done(t, second))
			if n := rc.count(); n != 2 {
				t.Errorf("sends %d, want 2", n)
			}
			if got := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT cardinality(sent_at) FROM notify_rate_buckets WHERE bucket LIKE 's:i:%'"); got != 1 {
				t.Errorf("send-log entries %d, want 1", got)
			}
		})
	}
}
