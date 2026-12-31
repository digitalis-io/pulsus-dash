//go:build itest

package notify_test

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// New alerts first (ADR-0098): messages that only tell alerts after a mute, at the worker.

// lift does what a new message of the lane does when it is enqueued.
func (l laneQ) lift(t *testing.T) {
	t.Helper()
	if err := l.e.db.Tx(itestCtx(t), l.e.org, func(ctx context.Context, tx *store.OrgTx) error {
		return tx.LiftAfterMute(ctx, [][]byte{l.key()}, "waiting for a send token")
	}); err != nil {
		t.Errorf("lift: %v", err)
	}
}

// TestAfterMuteSlots: marked messages have at most half of the worker's slots, but one at the least; others take what is free.
func TestAfterMuteSlots(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		for _, x := range []struct{ workers, want int64 }{{5, 2}, {1, 1}} {
			var now, most atomic.Int64
			free := make(chan struct{})
			release := sync.OnceFunc(func() { close(free) })
			rc := newReceiver(t, func(_ int, w http.ResponseWriter, r *http.Request) {
				if n := now.Add(1); n > most.Load() {
					most.Store(n)
				}
				<-free
				now.Add(-1)
			})
			t.Cleanup(release) // before the receiver closes
			cp := e.hookPoint(t, rc.URL)
			var ids []uuid.UUID
			for range 8 {
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), AfterMute: true})
				ids = append(ids, id)
			}
			r := e.start(t, wopts{workers: int(x.workers)})
			waitFor(t, 30*time.Second, "marked messages are being sent", func() bool { return now.Load() == x.want })
			time.Sleep(time.Second)
			if got := most.Load(); got != x.want {
				t.Errorf("%d workers: %d marked messages at once, want %d", x.workers, got, x.want)
			}
			if x.workers > 1 {
				notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
				waitFor(t, 2*time.Second, "another message is being sent beside them", func() bool { return now.Load() == x.want+1 })
			}
			release()
			for _, id := range ids {
				waitFor(t, 30*time.Second, "all end", e.done(t, id))
			}
			r.stop()
		}
	})
}

// TestAfterMuteTokens: at 4 per interval marked messages get 2 of the tokens, and the others the rest at once.
func TestAfterMuteTokens(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, status(http.StatusOK))
		cp := e.limitedCP(t, rc, 4)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET delivery = jsonb_set(delivery, '{rateLimit,intervalSeconds}', '600') WHERE id = $1", cp)
		for range 6 {
			notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), AfterMute: true})
		}
		e.start(t, wopts{})
		waitFor(t, 30*time.Second, "the others wait for a token", func() bool {
			return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE done_at IS NULL AND last_error = 'waiting for a send token'") == 4
		})
		if n := rc.count(); n != 2 {
			t.Fatalf("%d marked messages were sent, want half of the 4 tokens", n)
		}
		for range 2 {
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			waitFor(t, 5*time.Second, "a new message gets a token", e.done(t, id))
		}
	})
}

// TestAfterMuteLifted: a new message of the group comes just as the worker finds no token for the marked one before it: that one isn't put
// off, takes a token of the others, and the new one follows.
func TestAfterMuteLifted(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, status(http.StatusOK))
		cp := e.limitedCP(t, rc, 4)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET delivery = jsonb_set(delivery, '{rateLimit,intervalSeconds}', '600') WHERE id = $1", cp)
		for range 2 { // they take the tokens of the marked ones
			notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), AfterMute: true})
		}
		held, l := uuid.New(), e.laneQ(cp, "g")
		var lifted atomic.Bool
		e.start(t, wopts{at: func(p notify.HookPoint, i *notify.HookInfo) bool {
			if p == notify.HookBuckets && i.Job == held && !lifted.Swap(true) {
				l.lift(t)
			}
			return true
		}})
		waitFor(t, 30*time.Second, "the first two", func() bool { return rc.count() == 2 })
		l.add(t, l.msg("B"), func(j *notifytest.Job) { j.AfterMute, j.ID = true, held })
		next := l.add(t, l.msg("B", "C"))
		waitFor(t, 10*time.Second, "the new message", e.done(t, next))
		if got := rc.said(t); !strings.HasSuffix(got, "| B | B C") || !lifted.Load() {
			t.Errorf("the receiver got %q, want the marked message and then the new one", got)
		}
	})
}

// TestAfterMuteOwnPart: a marked message is refused with what it took over: its own part is marked too, unless a new message of the group came
// while it was sent.
func TestAfterMuteOwnPart(t *testing.T) {
	for _, lifted := range []bool{false, true} {
		t.Run(map[bool]string{false: "alone", true: "a new message comes"}[lifted], func(t *testing.T) {
			orderClusters(t, func(t *testing.T, e *env) {
				rc := answering(t, func(i int, says string) int {
					switch {
					case i == 0:
						return http.StatusServiceUnavailable
					case about(says, "A") && about(says, "B"):
						return http.StatusRequestEntityTooLarge
					}
					return http.StatusOK
				})
				cp := e.hookPoint(t, rc.URL)
				l := e.laneQ(cp, "g")
				var m2 atomic.Value
				e.start(t, wopts{at: func(p notify.HookPoint, i *notify.HookInfo) bool {
					if p == notify.HookAfterSend && lifted && i.Job == m2.Load() {
						l.lift(t)
					}
					return true
				}})
				e.parked(t, l.add(t, l.msg("-A"), func(j *notifytest.Job) { j.AfterMute = true }))
				l.add(t, l.msg("B"), func(j *notifytest.Job) { j.AfterMute, j.ID = true, uuid.New(); m2.Store(j.ID) })
				own := l.ownPart(t, 30*time.Second)
				if got := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT after_mute::int FROM delivery_jobs WHERE id = $1", own) == 1; got == lifted {
					t.Errorf("the own part is marked: %v, want %v", got, !lifted)
				}
				e.wantStatus(t, "the own part", own, "delivered")
			})
		})
	}
}

// TestAfterMuteOtherLog: a marked message lets a new one have the only token of a log, but not one that waits for another: that of a contact point with a limit
// of its own, which shares the host.
func TestAfterMuteOtherLog(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, status(http.StatusOK))
		slow := e.limitedCP(t, rc, 1)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET delivery = jsonb_set(delivery, '{rateLimit,intervalSeconds}', '3600') WHERE id = $1", slow)
		cp := e.hookPoint(t, rc.URL)
		e.start(t, wopts{hostLimits: map[string]notify.RateLimit{"127.0.0.1": {Count: 1, Interval: time.Second}}})
		first, _ := notifytest.Enqueue(t, e.db, e.org, slow, notifytest.Job{Notification: notifytest.Fixture(1)})
		waitFor(t, 10*time.Second, "the first", e.done(t, first))
		waits, _ := notifytest.Enqueue(t, e.db, e.org, slow, notifytest.Job{Notification: notifytest.Fixture(1)})
		waitFor(t, 10*time.Second, "the next waits for an hour", func() bool {
			return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE id = $1 AND last_error = 'waiting for a send token' AND due_at > now() + interval '50 minutes'", waits) == 1
		})
		marked, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), AfterMute: true})
		waitFor(t, 10*time.Second, "the marked message to the other contact point", e.done(t, marked))
	})
}

// TestAfterMuteDigestRemade: a digest after a mute, of which two of five members fitted, is tried in vain. Then newer messages come: the alert of the first member ended, that of the second
// still fires. The next attempt tells the second alone, the rest stays where it is, and the history has what was sent. When nothing is left, nothing is sent.
func TestAfterMuteDigestRemade(t *testing.T) {
	for _, left := range []bool{true, false} {
		eachCluster(t, map[bool]string{true: "one is left", false: "none is left"}[left], func(t *testing.T, e *env) {
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				if i == 0 {
					w.Header().Set("Retry-After", "600")
					w.WriteHeader(http.StatusServiceUnavailable)
				}
			})
			cp := e.digestPoint(t, rc.URL, 2)
			ms := shortMembers(5)
			job, _ := e.digestJobOf(t, cp, "webhook", ms)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET after_mute = true, payload = jsonb_set(payload, '{digest,cause}', '\"after_mute\"') WHERE id = $1", job)
			w := e.start(t, wopts{})
			waitFor(t, 15*time.Second, "the 503", func() bool { return e.job(t, job).attempt == 1 && !e.job(t, job).claimed })
			w.stop()
			ended, fires := ms[0].Alerts[0], ms[1].Alerts[0]
			at := time.Now().UTC()
			ended.Status, ended.EndsAt = "resolved", &at
			second := []notify.Alert{fires}
			if !left {
				second = nil // told as over before, so the newest message doesn't list it
			}
			for _, id := range []uuid.UUID{e.news(t, cp, "g1", ended), e.news(t, cp, "g2", second...)} {
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET due_at = now() + interval '1 hour' WHERE id = $1", id)
			}
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET digest_due_at = now() WHERE id = $1", job)
			e.start(t, wopts{})
			waitFor(t, 15*time.Second, "its end", e.done(t, job))
			want, status, posts := "firing m2", "delivered", 2
			if !left {
				want, status, posts = "", "expired", 1
			}
			if got := e.job(t, job).status; got != status || rc.count() != posts {
				t.Fatalf("the digest ends %s after %d requests, want %s after %d", got, rc.count(), status, posts)
			}
			if left {
				if s := saidOf(t, rc.all()[1].body); s.names() != want {
					t.Errorf("the second attempt says %q, want %q", s.names(), want)
				}
				if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT string_agg(sent_as || ' ' || encode(labels_hash, 'hex'), ',') FROM alert_notifications WHERE job_id = $1", job); got != "firing "+fires.Key[32:] {
					t.Errorf("the history says %q, want the second alone", got)
				}
			}
			if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT string_agg(payload->>'groupKey' || ' ' || cause, ',' ORDER BY seq) FROM notify_digest_members m JOIN notify_digests d ON d.id = m.digest_id"); got != "g3 after_mute,g4 after_mute,g5 after_mute" {
				t.Errorf("the rest waits as %q", got)
			}
		})
	}
}
