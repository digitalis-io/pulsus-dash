//go:build itest

package notify_test

import (
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// New alerts first (ADR-0098): messages that only tell alerts after a mute, at the worker.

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

// TestAfterMutePassed: a new message of the group doesn't wait for the marked one before it, which waits for a token of its own: it goes at once with all that the marked one tells, and that one
// isn't sent any more.
func TestAfterMutePassed(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, status(http.StatusOK))
		cp := e.limitedCP(t, rc, 4)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE contact_points SET delivery = jsonb_set(delivery, '{rateLimit,intervalSeconds}', '600') WHERE id = $1", cp)
		for range 2 { // they take the tokens of the marked ones
			notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), AfterMute: true})
		}
		l := e.laneQ(cp, "g")
		e.start(t, wopts{})
		waitFor(t, 30*time.Second, "the first two", func() bool { return rc.count() == 2 })
		marked := l.add(t, l.msg("B", "-A"), func(j *notifytest.Job) { j.AfterMute = true })
		waitFor(t, 10*time.Second, "the marked one waits", func() bool { return e.job(t, marked).lastErr == notify.MsgSendToken })
		next := l.add(t, l.msg("B", "C"))
		waitFor(t, 5*time.Second, "the new message", e.done(t, next))
		if got := rc.said(t); !strings.HasSuffix(got, "| B C -A") {
			t.Errorf("the receiver got %q, want the new message with the end of A last", got)
		}
		e.set(t, marked, setDue)
		waitFor(t, 10*time.Second, "the end of the marked one", e.done(t, marked))
		e.wantSkipped(t, marked)
	})
}

// TestAfterMuteOwnPart: a marked message is refused with what it took over: its own part is marked too. When it is an ordinary one that passed a marked one, that goes first, before its own part, and
// isn't marked any more.
func TestAfterMuteOwnPart(t *testing.T) {
	for _, marked := range []bool{true, false} {
		t.Run(fmt.Sprintf("the refused one is marked %v", marked), func(t *testing.T) {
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
				e.start(t, wopts{})
				first := l.add(t, l.msg("-A"), func(j *notifytest.Job) { j.AfterMute = true })
				e.parked(t, first)
				l.add(t, l.msg("B"), func(j *notifytest.Job) { j.AfterMute = marked })
				own := l.ownPart(t, 30*time.Second)
				for id, what := range map[uuid.UUID]string{own: "the own part", first: "the first"} {
					if got := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT after_mute::int FROM delivery_jobs WHERE id = $1", id) == 1; got != marked {
						t.Errorf("%s is marked: %v, want %v", what, got, marked)
					}
					e.wantStatus(t, what, id, "delivered")
				}
				rc.wantSaid(t, "-A | B -A | -A | B")
			})
		})
	}
}

// TestAfterMuteOwnPartToken: a marked message waits for a send token of the marked ones, for long, and an ordinary one that took its end over is refused. The marked one is an ordinary one from then on,
// which the other tokens are for too: it goes before the own part, and the end of the old state is told. So it is when the token is near.
func TestAfterMuteOwnPartToken(t *testing.T) {
	for _, wait := range []string{"10 minutes", "25 seconds"} {
		t.Run(wait, func(t *testing.T) {
			orderClusters(t, func(t *testing.T, e *env) {
				rc := newReceiver(t, codes(http.StatusRequestEntityTooLarge, http.StatusOK))
				l := e.laneQ(e.hookPoint(t, rc.URL), "g")
				old := l.add(t, l.of("-A", "A/error"))
				e.set(t, old, "after_mute = true, last_error = $2, due_at = now() + $3::text::interval", notify.MsgSendToken, wait)
				e.start(t, wopts{})
				l.add(t, l.of("A/error", "B"))
				own := l.ownPart(t, 30*time.Second)
				rc.wantSaid(t, "B A/error -A | A/error -A | B A/error")
				e.wantStatus(t, "the marked one", old, "delivered")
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

// TestOldNewsLeftOut: a digest, of which two of five members fitted, is tried in vain. Then newer messages are delivered: the alert of the first member ended, that of the second still fires, or is over too.
// What is left goes on as a job of its own with a key of its own; the rest of the digest stays where it is, and the history has for each job what it said. When nothing is left, nothing is sent.
func TestOldNewsLeftOut(t *testing.T) {
	for _, cause := range []string{"rate_limit", "after_mute"} {
		for _, left := range []bool{true, false} {
			eachCluster(t, cause+"/"+map[bool]string{true: "one is left", false: "none is left"}[left], func(t *testing.T, e *env) {
				rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
					if i == 0 {
						soon(w)
					}
				})
				cp := e.digestPoint(t, rc.URL, 2)
				ms := shortMembers(5)
				job, _ := e.digestJobOf(t, cp, "webhook", ms)
				e.set(t, job, "after_mute = $2, payload = jsonb_set(payload, '{digest,cause}', to_jsonb($3::text))", cause == "after_mute", cause)
				e.start(t, wopts{})
				waitFor(t, 15*time.Second, "the 503", func() bool { return e.job(t, job).attempt == 1 && !e.job(t, job).claimed })
				ended, fires := ms[0].Alerts[0], ms[1].Alerts[0]
				at := time.Now().UTC()
				ended.Status, ended.EndsAt = "resolved", &at
				second := []notify.Alert{fires}
				if !left {
					second = nil // told as over before, so the newest message doesn't list it
				}
				for _, id := range []uuid.UUID{e.news(t, cp, "g1", ended), e.news(t, cp, "g2", second...)} {
					waitFor(t, 15*time.Second, "a newer message", e.done(t, id))
				}
				e.set(t, job, "digest_due_at = now()")
				waitFor(t, 15*time.Second, "its end", e.done(t, job))
				e.nonePending(t)
				if got := e.job(t, job); got.status != "expired" || got.lastErr != orderSuperseded {
					t.Errorf("the digest ends %s, %q, want replaced", got.status, got.lastErr)
				}
				want := 3
				if left {
					want = 4
				}
				rs := rc.all()
				if len(rs) != want {
					t.Fatalf("%d requests, want %d", len(rs), want)
				}
				if left {
					if got := saidOf(t, rs[3].body).names(); got != "firing m2" {
						t.Errorf("what is left says %q, want the second alone", got)
					}
					if rs[0].header.Get("Idempotency-Key") == rs[3].header.Get("Idempotency-Key") {
						t.Error("another body has the key of the first")
					}
				}
				history := func(status string) string {
					return storetest.QueryString(t, e.tdb.SuperURL, `SELECT coalesce(string_agg(n.sent_as || ' ' || encode(n.labels_hash, 'hex'), ',' ORDER BY n.labels_hash), '') FROM alert_notifications n
						JOIN delivery_jobs j ON j.id = n.job_id WHERE j.payload->'digest' IS NOT NULL AND j.status = $1`, status)
				}
				if got := history("expired"); got != "firing "+ms[0].Alerts[0].Key[32:]+",firing "+fires.Key[32:] {
					t.Errorf("the history says of the digest %q, want both", got)
				}
				if got := history("delivered"); left && got != "firing "+fires.Key[32:] || !left && got != "" {
					t.Errorf("the history says that %q was delivered in a digest", got)
				}
				if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT string_agg(payload->>'groupKey' || ' ' || cause, ',' ORDER BY seq) FROM notify_digest_members m JOIN notify_digests d ON d.id = m.digest_id"); got != strings.ReplaceAll("g3 X,g4 X,g5 X", "X", cause) {
					t.Errorf("the rest waits as %q", got)
				}
			})
		}
	}
}
