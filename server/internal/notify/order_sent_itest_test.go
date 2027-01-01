//go:build itest

package notify_test

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The one rule of the order (ADR-0086 §10): a receiver never gets news of an alert that is older than what was already sent to it, in
// whatever form both messages are, and nobody stays ignorant of an alert that still fires.

// oldForms are the forms that a message can wait in. Each queues one that says specs of the group g, and returns its job.
var oldForms = []struct {
	name string
	// tried: it is sent once before the newer message, and the receiver asks for time. short: the receiver refuses it before.
	tried, short bool
	add          func(t *testing.T, e *env, l laneQ, specs ...string) uuid.UUID
}{
	{"message, waits", false, false, addSingle(false)},
	{"message, retried", true, false, addSingle(false)},
	{"marked message, waits", false, false, addSingle(true)},
	{"marked message, retried", true, false, addSingle(true)},
	{"digest, waits", false, false, addDigest("rate_limit")},
	{"digest, retried", true, false, addDigest("rate_limit")},
	{"marked digest, waits", false, false, addDigest("after_mute")},
	{"marked digest, retried", true, false, addDigest("after_mute")},
	{"schedule digest, retried", true, false, addDigest("schedule")},
	{"short form, retried", true, true, addDigest("rate_limit")},
}

func addSingle(marked bool) func(*testing.T, *env, laneQ, ...string) uuid.UUID {
	return func(t *testing.T, e *env, l laneQ, specs ...string) uuid.UUID {
		t.Helper()
		id := l.add(t, l.of(specs...))
		e.set(t, id, "after_mute = $2", marked)
		return id
	}
}

// addDigest queues a digest of two groups, l's and another with the alert Z.
func addDigest(cause string) func(*testing.T, *env, laneQ, ...string) uuid.UUID {
	return func(t *testing.T, e *env, l laneQ, specs ...string) uuid.UUID {
		t.Helper()
		z := e.laneQ(l.cp, "another group")
		z.cast = l.cast
		id, _ := e.digestJobOf(t, l.cp, "webhook", []notify.Notification{l.of(specs...), z.of("Z")})
		e.set(t, id, "after_mute = $2, payload = jsonb_set(payload, '{digest,cause}', to_jsonb($3::text))", cause == "after_mute", cause)
		return id
	}
}

// of is msg in the lane's group.
func (l laneQ) of(specs ...string) notify.Notification {
	n := l.msg(specs...)
	now := time.Now().UTC()
	n.GroupKey, n.CollectedAt = l.name, &now
	return n
}

// soon answers 503 with a Retry-After within the lifetime of a digest's job here.
func soon(w http.ResponseWriter) {
	w.Header().Set("Retry-After", "600")
	w.WriteHeader(http.StatusServiceUnavailable)
}

// waits puts the job off for half an hour, however it is due.
func (e *env) waits(t *testing.T, id uuid.UUID) {
	t.Helper()
	e.set(t, id, "due_at = CASE WHEN digest_due_at IS NULL THEN now() + interval '30 minutes' ELSE due_at END, digest_due_at = digest_due_at + interval '30 minutes'")
}

func (e *env) allDue(t *testing.T) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `UPDATE delivery_jobs SET due_at = CASE WHEN digest_due_at IS NULL THEN now() ELSE due_at END,
		digest_due_at = CASE WHEN digest_due_at IS NULL THEN NULL ELSE now() END WHERE done_at IS NULL AND claim_expires_at IS NULL`)
}

func (e *env) nonePending(t *testing.T) {
	t.Helper()
	waitFor(t, 30*time.Second, "no message waits", func() bool {
		return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE done_at IS NULL") == 0
	})
}

// TestNothingOlderThanSent: a message waits, in each form, when a newer one of its group arrives, singly or in a digest. What is then still sent of the
// old one has nothing that the newer made old: not that an alert fires which is over, or fires in another state; not that one is over which fires again. An alert
// that the newer doesn't make old is told.
func TestNothingOlderThanSent(t *testing.T) {
	for _, f := range oldForms {
		for _, digest := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/a newer digest %v", f.name, digest), func(t *testing.T) {
				orderClusters(t, func(t *testing.T, e *env) {
					busyAt := map[bool]int{false: 0, true: 1}[f.short]
					rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
						switch {
						case f.short && i == 0:
							w.WriteHeader(http.StatusRequestEntityTooLarge)
						case f.tried && i == busyAt:
							soon(w)
						}
					})
					cp := e.digestPoint(t, rc.URL, 0)
					l := e.laneQ(cp, "g")
					// A and S fire, E is over, U is told here alone.
					old := f.add(t, e, l, "A", "S", "U", "-E")
					if !f.tried {
						e.waits(t, old)
					}
					w := e.start(t, wopts{})
					sent := 0
					if f.tried {
						sent = busyAt + 1
						waitFor(t, 20*time.Second, "the first attempt", func() bool {
							return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE done_at IS NULL AND attempt = 1 AND claim_expires_at IS NULL") == 1
						})
					}
					// A is over, S is now NoData, E fires again; U still fires, and is muted.
					news := []string{"S/nodata", "E/error", "-A", "~U"}
					if digest {
						addDigest("rate_limit")(t, e, l, news...)
					} else {
						l.add(t, l.of(news...))
					}
					waitFor(t, 20*time.Second, "the newer message", func() bool { return rc.count() == sent+1 })
					waitFor(t, 20*time.Second, "its end", func() bool {
						return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE done_at IS NULL") == 1
					})
					e.allDue(t)
					e.nonePending(t)
					w.stop()
					for _, bad := range []string{"A", "S", "-E"} {
						if slices.Contains(words(rc.saidFrom(t, sent+1)), bad) {
							t.Errorf("after the newer message the receiver hears %q, which that made old: %q", bad, rc.said(t))
						}
					}
					if !slices.Contains(words(rc.saidFrom(t, sent)), "U") {
						t.Errorf("nobody hears of U, which still fires: %q", rc.said(t))
					}
				})
			})
		}
	}
}

// saidFrom is said from the request n on.
func (rc *receiver) saidFrom(t *testing.T, n int) string {
	t.Helper()
	var out []string
	for _, r := range rc.all()[n:] {
		out = append(out, readHook(t, r.body).says())
	}
	return strings.Join(out, " | ")
}

// words are the alerts of said. A short form has no states.
func words(said string) []string {
	out := strings.Fields(said)
	for i := range out {
		out[i] = strings.TrimSuffix(out[i], "/")
	}
	return out
}

// TestNothingOlderBesideSend: the check and the send are one. The end of an alert comes while the worker has a digest ready to send, or is being sent when
// the digest is due, or comes while the digest is being sent: in any case the last that the receiver hears is the end.
func TestNothingOlderBesideSend(t *testing.T) {
	for _, cause := range []string{"rate_limit", "after_mute"} {
		t.Run(cause+"/before the mark", func(t *testing.T) {
			orderClusters(t, func(t *testing.T, e *env) {
				rc := newReceiver(t, status(http.StatusOK))
				cp := e.digestPoint(t, rc.URL, 0)
				l := e.laneQ(cp, "g")
				job := addDigest(cause)(t, e, l, "A", "B")
				did := false
				e.start(t, wopts{at: func(p notify.HookPoint, i *notify.HookInfo) bool {
					if p == notify.HookBeforeMark && i.Job == job && !did {
						did = true
						l.add(t, l.of("B", "-A"))
						time.Sleep(1500 * time.Millisecond) // it could be sent by then
					}
					return true
				}})
				waitFor(t, 20*time.Second, "both", func() bool { return rc.count() >= 2 })
				e.nonePending(t)
				if got := rc.said(t); got != "B Z | B -A" {
					t.Errorf("the receiver got %q, want the digest, which doesn't say any more that A fires, and then the end", got)
				}
			})
		})
		for _, endFirst := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/one in flight, the end first %v", cause, endFirst), func(t *testing.T) {
				orderClusters(t, func(t *testing.T, e *env) {
					free := make(chan struct{})
					rc := newReceiver(t, func(i int, _ http.ResponseWriter, _ *http.Request) {
						if i == 0 {
							<-free
						}
					})
					open := func() {
						select {
						case <-free:
						default:
							close(free)
						}
					}
					t.Cleanup(open)
					cp := e.digestPoint(t, rc.URL, 0)
					l := e.laneQ(cp, "g")
					fires := addDigest(cause)(t, e, l, "A", "B")
					e.waits(t, fires)
					end := l.add(t, l.of("B", "-A"))
					first, second := fires, end
					if endFirst {
						first, second = end, fires
					}
					e.waits(t, end)
					due := "due_at = CASE WHEN digest_due_at IS NULL THEN now() ELSE due_at END, digest_due_at = CASE WHEN digest_due_at IS NULL THEN NULL ELSE now() END"
					e.set(t, first, due)
					e.start(t, wopts{})
					waitFor(t, 20*time.Second, "the first is being sent", func() bool { return rc.count() == 1 })
					e.set(t, second, due)
					time.Sleep(1500 * time.Millisecond)
					if n := rc.count(); n != 1 {
						t.Errorf("the other message is sent beside it: %q", rc.said(t))
					}
					open()
					e.nonePending(t)
					said := slices.DeleteFunc(words(rc.said(t)), func(s string) bool { return s != "A" && s != "-A" })
					if len(said) == 0 || said[len(said)-1] != "-A" {
						t.Errorf("the receiver got %q, want the end of A last", rc.said(t))
					}
				})
			})
		}
	}
}

// TestOldNewsHoldsNothing: a digest isn't held for the paused rule of an alert that a newer message made old, and the page of a new alert in a short form
// isn't left to a message that waits behind those of new alerts.
func TestOldNewsHoldsNothing(t *testing.T) {
	t.Run("paused rule", func(t *testing.T) {
		orderClusters(t, func(t *testing.T, e *env) {
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				if i == 0 {
					soon(w)
				}
			})
			cp := e.digestPoint(t, rc.URL, 0)
			l := e.laneQ(cp, "g")
			l.rules = map[string]uuid.UUID{"A": e.seedRule(t)}
			n := l.of("A", "B")
			n.PauseCheckRules = &[]uuid.UUID{l.rule("A")}
			z := e.laneQ(cp, "h")
			id, _ := e.digestJobOf(t, cp, "webhook", []notify.Notification{n, z.of("Z")})
			e.set(t, id, "after_mute = true, payload = jsonb_set(payload, '{digest,cause}', '\"after_mute\"')")
			e.start(t, wopts{})
			waitFor(t, 20*time.Second, "the first attempt", func() bool { return e.job(t, id).attempt == 1 && !e.job(t, id).claimed })
			waitFor(t, 20*time.Second, "the end of A", e.done(t, l.add(t, l.of("B", "-A"))))
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", l.rule("A"))
			e.allDue(t)
			e.nonePending(t)
			if got := rc.saidFrom(t, 2); got != "B Z" && got != "Z B" {
				t.Errorf("the digest says %q, want B and Z", got)
			}
		})
	})
	t.Run("short form", func(t *testing.T) {
		orderClusters(t, func(t *testing.T, e *env) {
			rc := newReceiver(t, codes(http.StatusRequestEntityTooLarge, http.StatusOK))
			cp := e.digestPoint(t, rc.URL, 0)
			l := e.laneQ(cp, "g")
			job := addDigest("rate_limit")(t, e, l, "A", "B")
			w := e.start(t, wopts{at: func(p notify.HookPoint, i *notify.HookInfo) bool {
				return i == nil || i.Job == job || p != notify.HookClaimed
			}})
			waitFor(t, 20*time.Second, "the refusal", e.done(t, job))
			w.stop()
			marked := l.add(t, l.of("A", "B"))
			e.set(t, marked, "after_mute = true, due_at = now() + interval '1 hour'")
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET claim_expires_at = NULL WHERE id = $1", shortOf(job))
			e.start(t, wopts{})
			waitFor(t, 20*time.Second, "the short form", e.done(t, shortOf(job)))
			if rc.count() != 2 || !slices.Contains(words(rc.saidFrom(t, 1)), "A") {
				t.Errorf("the receiver got %q, want the page of A in the short form", rc.said(t))
			}
		})
	})
}

// TestSentUnread: while what was sent since can't be read, a message is put off, never sent unchecked.
func TestSentUnread(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, status(http.StatusOK))
		cp := e.digestPoint(t, rc.URL, 0)
		l := e.laneQ(cp, "g")
		single, digest := l.add(t, l.of("A")), addDigest("rate_limit")(t, e, l, "A")
		bad := e.news(t, cp, "g")
		e.set(t, bad, `status = 'delivered', done_at = now() + interval '1 minute', payload = '{"digest": {"members": 1}}', order_key = NULL`)
		e.start(t, wopts{})
		for _, id := range []uuid.UUID{single, digest} {
			waitFor(t, 15*time.Second, "the put-off", func() bool { return e.job(t, id).lastErr == "newer messages could not be read" })
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE id = $1 AND coalesce(digest_due_at, due_at) > now() + interval '20 seconds'", id); n != 1 {
				t.Error("it is looked at again too soon")
			}
		}
		if n := rc.count(); n != 0 || !strings.Contains(string(e.logs.Bytes()), "alerting_delivery_order_failed") {
			t.Fatalf("%d requests, want none, and a line in the log", n)
		}
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM delivery_jobs WHERE id = $1", bad)
		e.allDue(t)
		e.nonePending(t)
		if n := rc.count(); n != 2 {
			t.Errorf("%d requests, want 2", n)
		}
	})
}

// TestTakenOverIsAsOld: a message takes over the end of A from one that waits. A digest that was decided between the two told that A goes on, as NoData: the end is as old as the message that had it, and goes.
func TestTakenOverIsAsOld(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, status(http.StatusOK))
		cp := e.digestPoint(t, rc.URL, 0)
		l := e.laneQ(cp, "g")
		e.waits(t, l.add(t, l.of("-A", "-C")))
		e.start(t, wopts{})
		waitFor(t, 20*time.Second, "the digest", e.done(t, addDigest("rate_limit")(t, e, l, "A/nodata")))
		l.add(t, l.of("B", "~A/nodata"))
		waitFor(t, 20*time.Second, "the next message", func() bool { return rc.count() == 2 })
		rc.wantSaid(t, "A/nodata Z | B -C")
	})
}

// TestRestOfGroupThatFires: "A fires, B ended" is put off, and a digest tells the group's newer news. What is left, the end of B, says of the group what that news says: it fires while any alert of
// it does, told or muted, and is over when none does, also when the rest is put off again meanwhile. Its text is about B.
func TestRestOfGroupThatFires(t *testing.T) {
	for _, tc := range []struct {
		name  string
		news  []string
		later []string // what a digest tells when the rest was put off too
		want  string   // of the group, by the last request
	}{
		{"it fires in another state", []string{"A/nodata"}, nil, "firing"},
		{"it is muted", []string{"C", "~A/nodata"}, nil, "firing"},
		{"it is over", []string{"-A"}, nil, "resolved"},
		{"it is over by the time that the rest arrives", []string{"A/nodata"}, []string{"-A/nodata"}, "resolved"},
	} {
		eachCluster(t, tc.name, func(t *testing.T, e *env) {
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				if i == 0 || i == 2 && tc.later != nil {
					soon(w)
				}
			})
			l := e.laneQ(e.digestPoint(t, rc.URL, 0), "g")
			l.add(t, l.of("A", "-B"))
			e.start(t, wopts{})
			putOff := func(n int) {
				t.Helper()
				waitFor(t, 20*time.Second, "the put-off", func() bool {
					return rc.count() == n && storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE done_at IS NULL AND attempt = 1 AND claim_expires_at IS NULL") == 1
				})
			}
			putOff(1)
			waitFor(t, 20*time.Second, "the digest", e.done(t, addDigest("rate_limit")(t, e, l, tc.news...)))
			e.allDue(t)
			if tc.later != nil {
				putOff(3)
				if s := saidOf(t, rc.all()[2].body); s.Status != "firing" {
					t.Errorf("the rest says %s, want firing", s.Status)
				}
				waitFor(t, 20*time.Second, "the later digest", e.done(t, addDigest("rate_limit")(t, e, l, tc.later...)))
				e.allDue(t)
			}
			e.nonePending(t)
			rs := rc.all()
			s := saidOf(t, rs[len(rs)-1].body)
			if s.Status != tc.want || s.names() != "resolved B" || !strings.Contains(s.Title, "Resolved") {
				t.Errorf("the rest says %s, %q, %q; want %s and the end of B", s.Status, s.Title, s.names(), tc.want)
			}
		})
	}
}

// TestEndRetriedWhileGroupFires: "B ended, all is over" is put off, and a digest tells meanwhile that C fires. The end of B is still told, and the group, by the same request, is one that fires, not over;
// also when that is put off once more and what was told since changes.
func TestEndRetriedWhileGroupFires(t *testing.T) {
	for _, tc := range []struct {
		name  string
		later []string // what a digest tells when the message was put off again
		want  string
	}{
		{"it goes on firing", nil, "firing"},
		{"it is over after all", []string{"-C"}, "resolved"},
		{"another fires", []string{"D"}, "firing"},
	} {
		eachCluster(t, tc.name, func(t *testing.T, e *env) {
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				if i == 0 || i == 2 && tc.later != nil {
					soon(w)
				}
			})
			l := e.laneQ(e.digestPoint(t, rc.URL, 0), "g")
			l.add(t, l.of("-B"))
			e.start(t, wopts{})
			putOff := func(n int) {
				t.Helper()
				waitFor(t, 20*time.Second, "the put-off", func() bool {
					return rc.count() == n && storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE done_at IS NULL AND attempt = 1 AND claim_expires_at IS NULL") == 1
				})
			}
			putOff(1)
			waitFor(t, 20*time.Second, "the digest", e.done(t, addDigest("rate_limit")(t, e, l, "C")))
			e.allDue(t)
			if tc.later != nil {
				putOff(3)
				waitFor(t, 20*time.Second, "the later digest", e.done(t, addDigest("rate_limit")(t, e, l, tc.later...)))
				e.allDue(t)
			}
			e.nonePending(t)
			rs := rc.all()
			if s := saidOf(t, rs[len(rs)-1].body); s.Status != tc.want || s.names() != "resolved B" {
				t.Errorf("the last request says %s, %q; want %s and the end of B", s.Status, s.names(), tc.want)
			}
		})
	}
}

// TestRestKeepsGate (#703): what is left of a digest with owner-of-origin work is gated as the digest was: no worker of an earlier release claims it, and when it is refused, no short form is sent.
func TestRestKeepsGate(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
			switch i {
			case 0:
				soon(w)
			case 2:
				w.WriteHeader(http.StatusRequestEntityTooLarge)
			}
		})
		cp := e.digestPoint(t, rc.URL, 0)
		l, h := e.laneQ(cp, "g"), e.laneQ(cp, "h")
		z := e.laneQ(cp, "another group")
		job, _ := e.digestJobOf(t, cp, "webhook", []notify.Notification{l.of("A"), h.of("B"), z.of("Z")})
		e.set(t, job, "gate_due_at = now()") // the trigger does the rest, as at an insert with an owner's member
		e.start(t, wopts{})
		waitFor(t, 20*time.Second, "the 503", func() bool { return e.job(t, job).attempt == 1 && !e.job(t, job).claimed })
		waitFor(t, 20*time.Second, "the end of A", e.done(t, l.add(t, l.of("-A"))))
		e.set(t, job, "gate_due_at = now()")
		e.nonePending(t)
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE payload->'digest' IS NOT NULL AND id <> $1 AND gate_due_at IS NOT NULL AND digest_due_at IS NULL AND isfinite(gate_expires_at)", job); n != 1 {
			t.Errorf("%d gated jobs of what is left, want 1", n)
		}
		if got := rc.saidFrom(t, 2); got != "B Z" {
			t.Errorf("after the end of A the receiver got %q, want the rest once and no short form", got)
		}
	})
}
