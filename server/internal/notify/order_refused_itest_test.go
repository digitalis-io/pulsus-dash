//go:build itest

package notify_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// A message that is refused for its content and had taken over alerts (#790): it is sent again without them, as
// a job of its own, after the message that it took them from.

// answering is a receiver that answers each request by its number (from 0) and what its body says (hookBody.says):
// a status, http.StatusServiceUnavailable with a Retry-After of an hour. A body names A, of the highest severity, first.
func answering(t *testing.T, answer func(i int, says string) int) *receiver {
	return newBodyReceiver(t, func(i int, w http.ResponseWriter, r *http.Request) {
		var b hookBody
		if err := json.Unmarshal(r.Context().Value(bodyKey{}).([]byte), &b); err != nil {
			t.Errorf("request %d: %v", i, err)
		}
		switch code := answer(i, b.says()); code {
		case http.StatusServiceUnavailable:
			busy(w)
		default:
			w.WriteHeader(code)
		}
	})
}

// about reports whether a body says anything of the alert.
func about(says, alert string) bool {
	return slices.ContainsFunc(strings.Fields(says), func(s string) bool { return strings.TrimPrefix(s, "-") == alert })
}

// ownParts are the lane's jobs that carry a refused message's own part, in the order they were made.
func (l laneQ) ownParts(t *testing.T) []uuid.UUID {
	t.Helper()
	var out []uuid.UUID
	for _, r := range storetest.QueryRows(t, l.e.tdb.SuperURL, `SELECT id::text FROM delivery_jobs WHERE org_id = $1 AND order_key = $2
		AND payload->'alone' = 'true' ORDER BY created_at`, uuid.UUID(l.e.org), l.key()) {
		out = append(out, uuid.MustParse(r[0]))
	}
	return out
}

// ownPart waits until the refused message's own part has ended and returns it.
func (l laneQ) ownPart(t *testing.T, within time.Duration) uuid.UUID {
	t.Helper()
	waitFor(t, within, "the refused message's own part", func() bool {
		ids := l.ownParts(t)
		return len(ids) == 1 && l.e.done(t, ids[0])()
	})
	return l.ownParts(t)[0]
}

func (e *env) wantStatus(t *testing.T, what string, id uuid.UUID, want string) {
	t.Helper()
	if s := e.job(t, id); s.status != want {
		t.Errorf("%s is %s (%s), want %s", what, s.status, s.lastErr, want)
	}
}

func (rc *receiver) wantSaid(t *testing.T, want string) {
	t.Helper()
	if got := rc.said(t); got != want {
		t.Errorf("the receiver got %q, want %q", got, want)
	}
}

// TestOrderRefusedSentAlone (#790, acceptance 1): the receiver takes A's end and B's page, but not both in one
// body. B's page took the end over from a message that waits an hour, and is refused. The end is then sent on
// its own, and B's page after it. The history has two messages, each with what it sent.
func TestOrderRefusedSentAlone(t *testing.T) {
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
		m1 := l.add(t, l.msg("-A"))
		e.parked(t, m1)
		nb := l.msg("B")
		m2 := l.add(t, nb)
		own := l.ownPart(t, 30*time.Second)
		rc.wantSaid(t, "-A | B -A | -A | B")
		e.wantStatus(t, "the refused message", m2, "failed")
		e.wantStatus(t, "A's message", m1, "delivered")
		e.wantStatus(t, "the own part", own, "delivered")
		reqs := rc.all()
		k := func(i int) string { return reqs[i].header.Get("Idempotency-Key") }
		if k(0) != k(2) || k(1) == k(3) || len(rc.keys()) != 3 {
			t.Errorf("idempotency keys %q %q %q %q, want one for each message", k(0), k(1), k(2), k(3))
		}
		// The delivery record (#765): the refused message is 1 failed and its own part 1 sent, beside A's
		// message; the deliveries after the refusal, A's first, clear the mark.
		if got := storetest.QueryString(t, e.tdb.SuperURL, `SELECT concat_ws(' ', sum(c.sent), sum(c.failed), bool_or(h.last_failed), max(h.last_failed_status))
			FROM (SELECT contact_point_id, sum(sent) sent, sum(failed) failed FROM notification_hour_counts GROUP BY 1) c
			JOIN pipeline_integration_health h USING (contact_point_id) WHERE c.contact_point_id = $1`, cp); got != "2 1 f 413" {
			t.Errorf("sent, failed, mark and latest status %q, want 2 1 f 413", got)
		}
		for id, want := range map[uuid.UUID]string{
			m2:  fmt.Sprintf("resolved %s, firing %s", l.rule("A"), l.rule("B")),
			own: fmt.Sprintf("firing %s", l.rule("B")),
		} {
			if got := storetest.QueryString(t, e.tdb.SuperURL, `SELECT string_agg(sent_as || ' ' || rule_id, ', ' ORDER BY rule_id) FROM alert_notifications
				WHERE job_id = $1`, id); got != want {
				t.Errorf("members %q, want %q", got, want)
			}
		}
		for i, id := range map[int]uuid.UUID{1: m2, 3: own} {
			var stored notify.Notification
			if err := json.Unmarshal([]byte(storetest.QueryString(t, e.tdb.SuperURL, "SELECT payload::text FROM delivery_jobs WHERE id = $1", id)), &stored); err != nil {
				t.Fatal(err)
			}
			if got := e.previewOf(t, cp, id, stored); string(got) != string(reqs[i].body) {
				t.Errorf("the preview is not request %d:\n%s\n%s", i, got, reqs[i].body)
			}
			if s := string(reqs[i].body); strings.Contains(s, `"took"`) || strings.Contains(s, `"alone"`) {
				t.Errorf("request %d shows the worker's own fields: %s", i, s)
			}
		}
		b := readHook(t, reqs[3].body)
		if b.Status != "firing" || b.CommonLabels["alertname"] != "B" || b.CommonLabels["severity"] != nb.CommonLabels["severity"] {
			t.Errorf("the own part: status %s, common labels %v; want the message as it was decided", b.Status, b.CommonLabels)
		}
		// The own part has the refused message's place and lifetime.
		if n := storetest.QueryInt(t, e.tdb.SuperURL, `SELECT count(*) FROM delivery_jobs a, delivery_jobs b WHERE a.id = $1 AND b.id = $2 AND a.order_seq = b.order_seq
			AND a.expires_at = b.expires_at AND a.max_attempts = b.max_attempts AND a.timeout_ms = b.timeout_ms AND a.fencing = b.fencing`, m2, own); n != 1 {
			t.Error("the own part has another place, lifetime or limits than the refused message")
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM pipeline_integration_outcomes WHERE org_id = $1 AND outcome = 'failed'", uuid.UUID(e.org)); n != 1 {
			t.Errorf("%d failures in the contact point's health, want 1", n)
		}
		log := string(e.logs.Bytes())
		if strings.Count(log, `"alerting_delivery_sent_again"`) != 1 || !strings.Contains(log, own.String()) {
			t.Error("no alerting_delivery_sent_again log line with both jobs")
		}
	})
}

// TestOrderRefusedCases (#790 §4): what follows a refusal, case by case. M1 waits an hour when M2 passes it.
func TestOrderRefusedCases(t *testing.T) {
	const tooLarge = http.StatusRequestEntityTooLarge
	run := func(name string, fn func(t *testing.T, e *env)) {
		t.Run(name, func(t *testing.T) { orderClusters(t, fn) })
	}
	// firstBusy parks the first request and refuses every later body about A and B together.
	firstBusy := func(i int, says string) int {
		switch {
		case i == 0:
			return http.StatusServiceUnavailable
		case about(says, "A") && about(says, "B"):
			return tooLarge
		}
		return http.StatusOK
	}

	// A's end is what the receiver refuses: M1 fails too, and B arrives.
	run("a-end-refused", func(t *testing.T, e *env) {
		rc := answering(t, func(_ int, says string) int {
			if about(says, "A") {
				return tooLarge
			}
			return http.StatusOK
		})
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		m1 := l.add(t, l.msg("-A"))
		e.set(t, m1, setParked)
		m2 := l.add(t, l.msg("B"))
		e.start(t, wopts{})
		own := l.ownPart(t, 30*time.Second)
		rc.wantSaid(t, "B -A | -A | B")
		e.wantStatus(t, "A's message", m1, "failed")
		e.wantStatus(t, "the refused message", m2, "failed")
		e.wantStatus(t, "the own part", own, "delivered")
	})

	// Every later body is refused, the own part's too: it is not sent a third time.
	run("b-no-loop", func(t *testing.T, e *env) {
		rc := answering(t, func(i int, _ string) int {
			if i == 0 {
				return http.StatusServiceUnavailable
			}
			return tooLarge
		})
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		e.start(t, wopts{})
		m1 := l.add(t, l.msg("-A"))
		e.parked(t, m1)
		l.add(t, l.msg("B"))
		own := l.ownPart(t, 30*time.Second)
		e.wantStatus(t, "A's message", m1, "failed")
		e.wantStatus(t, "the own part", own, "failed")
		time.Sleep(5 * time.Second)
		rc.wantSaid(t, "-A | B -A | -A | B")
		if n := len(l.ownParts(t)); n != 1 {
			t.Errorf("%d own parts, want 1", n)
		}
	})

	// A 404 is not about the content: nothing is sent again, and M1 keeps its time.
	run("c-not-content", func(t *testing.T, e *env) {
		rc := answering(t, func(i int, _ string) int {
			return []int{http.StatusServiceUnavailable, http.StatusNotFound}[min(i, 1)]
		})
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		e.start(t, wopts{})
		m1 := l.add(t, l.msg("-A"))
		e.parked(t, m1)
		m2 := l.add(t, l.msg("B"))
		waitFor(t, 30*time.Second, "the message that passes", e.done(t, m2))
		time.Sleep(2 * time.Second)
		rc.wantSaid(t, "-A | B -A")
		e.wantStatus(t, "the message that passed", m2, "failed")
		e.parked(t, m1)
		if n := len(l.ownParts(t)); n != 0 {
			t.Errorf("%d own parts, want none", n)
		}
	})

	// What was taken over is an alert that still fires but is inhibited.
	run("d-inhibited", func(t *testing.T, e *env) {
		rc := answering(t, firstBusy)
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		e.start(t, wopts{})
		m1 := l.add(t, l.msg("A"))
		e.parked(t, m1)
		l.add(t, l.msg("B", "~A"))
		own := l.ownPart(t, 30*time.Second)
		rc.wantSaid(t, "A | A B | A | B")
		e.wantStatus(t, "A's page", m1, "delivered")
		e.wantStatus(t, "the own part", own, "delivered")
	})

	// The refusal comes at a retry, to another worker, which knows what was taken over from the stored payload.
	run("e-another-worker", func(t *testing.T, e *env) {
		rc := answering(t, func(i int, says string) int {
			if i == 1 {
				return http.StatusServiceUnavailable
			}
			return firstBusy(i, says)
		})
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		w1 := e.start(t, wopts{})
		m1 := l.add(t, l.msg("-A"))
		e.parked(t, m1)
		m2 := l.add(t, l.msg("B"))
		e.parked(t, m2)
		w1.stop()
		e.start(t, wopts{})
		e.set(t, m2, setDue)
		own := l.ownPart(t, 30*time.Second)
		rc.wantSaid(t, "-A | B -A | B -A | -A | B")
		e.wantStatus(t, "A's message", m1, "delivered")
		e.wantStatus(t, "the refused message", m2, "failed")
		e.wantStatus(t, "the own part", own, "delivered")
	})

	// M1's rule is paused: it is not made due. The own part passes it, and it is skipped after the resume.
	run("f-paused", func(t *testing.T, e *env) {
		rc := answering(t, func(_ int, says string) int { return firstBusy(1, says) })
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		rule := e.seedRule(t)
		l.rules = map[string]uuid.UUID{"A": rule}
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", rule)
		n1 := l.msg("-A")
		n1.PauseCheckRules = &[]uuid.UUID{rule}
		e.start(t, wopts{pauseRecheck: 10 * time.Minute})
		m1 := l.add(t, n1)
		e.parked(t, m1)
		l.add(t, l.msg("B"))
		own := l.ownPart(t, 15*time.Second)
		rc.wantSaid(t, "B -A | B")
		e.wantStatus(t, "the own part", own, "delivered")
		e.parked(t, m1)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = false WHERE id = $1", rule)
		e.set(t, m1, setDue)
		waitFor(t, 30*time.Second, "the held message ends", e.done(t, m1))
		e.wantSkipped(t, m1)
		rc.wantSaid(t, "B -A | B")
	})

	// M3 already waits when M2 is refused: it stays behind M1 and the own part.
	run("g-newer-waits", func(t *testing.T, e *env) {
		sending, queued := make(chan struct{}), make(chan struct{})
		var free sync.Once
		release := func() { free.Do(func() { close(queued) }) }
		rc := answering(t, func(i int, says string) int {
			if i == 1 {
				close(sending)
				<-queued
			}
			return firstBusy(i, says)
		})
		t.Cleanup(release)
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		e.start(t, wopts{})
		m1 := l.add(t, l.msg("-A"))
		e.parked(t, m1)
		l.add(t, l.msg("B"))
		select {
		case <-sending:
		case <-time.After(30 * time.Second):
			t.Fatal("the message that passes was not sent")
		}
		m3 := l.add(t, l.msg("-B"))
		release()
		waitFor(t, 30*time.Second, "the newest message", e.done(t, m3))
		rc.wantSaid(t, "-A | B -A | -A | B | -B")
		// The history has them in the order they were sent, though the own part was made last.
		if got := storetest.QueryString(t, e.tdb.SuperURL, `SELECT string_agg(l.outcome || ' ' || n.sent_as, ', ' ORDER BY n.at, n.job_id) FROM alert_notifications n
			JOIN notification_job_log l ON l.org_id = n.org_id AND l.job_id = n.job_id WHERE n.org_id = $1 AND n.rule_id = $2`, uuid.UUID(e.org), l.rule("B")); got != "failed firing, delivered firing, delivered resolved" {
			t.Errorf("B's history is %q, want its end last", got)
		}
	})

	// A save of the contact point holds its row and then takes its waiting jobs, while the worker records the
	// refusal: neither is aborted for a deadlock.
	run("i-contact-point-save", func(t *testing.T, e *env) {
		sending, locked := make(chan struct{}), make(chan struct{})
		var free sync.Once
		release := func() { free.Do(func() { close(locked) }) }
		rc := answering(t, func(i int, says string) int {
			if i == 1 {
				close(sending)
				<-locked
			}
			return firstBusy(i, says)
		})
		t.Cleanup(release)
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		e.start(t, wopts{})
		m1 := l.add(t, l.msg("-A"))
		e.parked(t, m1)
		l.add(t, l.msg("B"))
		select {
		case <-sending:
		case <-time.After(30 * time.Second):
			t.Fatal("the message that passes was not sent")
		}
		uid := storetest.QueryString(t, e.tdb.SuperURL, "SELECT uid FROM contact_points WHERE id = $1", l.cp)
		err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
			if _, err := tx.LockContactPoint(ctx, uid); err != nil {
				return err
			}
			release()
			waitFor(t, 30*time.Second, "the worker waits for the contact point", func() bool {
				return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") > 0
			})
			// Past the worker's one deadlock check (1 s after it began to wait): the save would be the one aborted.
			time.Sleep(1500 * time.Millisecond)
			_, err := tx.HideAuthJobs(ctx, l.cp, []string{"hook"})
			return err
		})
		if err != nil {
			t.Errorf("the save: %v", err)
		}
		l.ownPart(t, 30*time.Second)
		rc.wantSaid(t, "-A | B -A | -A | B")
		if log := string(e.logs.Bytes()); strings.Contains(log, "alerting_delivery_finalise_failed") {
			t.Error("the worker could not record the refusal")
		}
	})

	// The worker dies while it records the refusal: nothing was written, so the same body is refused again, and
	// there is one own part.
	run("h-crash", func(t *testing.T, e *env) {
		rc := answering(t, firstBusy)
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		short := func(j *notifytest.Job) { j.TimeoutMs = 1000 }
		var once sync.Once
		e.start(t, wopts{at: func(p notify.HookPoint, info *notify.HookInfo) bool {
			if p == notify.HookFinalise && rc.count() == 2 {
				once.Do(runtime.Goexit) // the run ends here, its transaction rolled back and its claim left
			}
			return true
		}})
		m1 := l.add(t, l.msg("-A"), short)
		e.parked(t, m1)
		l.add(t, l.msg("B"), short)
		own := l.ownPart(t, time.Minute)
		rc.wantSaid(t, "-A | B -A | B -A | -A | B")
		e.wantStatus(t, "the own part", own, "delivered")
		if rs := rc.all(); string(rs[1].body) != string(rs[2].body) || rs[1].header.Get("Idempotency-Key") != rs[2].header.Get("Idempotency-Key") {
			t.Error("the refused message was resent with another body or key")
		}
	})
}

// TestOrderRefusedWalk (#790 §4): the receiver is busy again, so A's message and the own part of the refused one
// both wait an hour when M3 passes them. M3 takes over from both: the walk passes the refused job, which has
// the own part's place. (i) M3 is accepted. (ii) It is refused too, and its own part arrives alone.
func TestOrderRefusedWalk(t *testing.T) {
	for _, tc := range []struct {
		name    string
		refused bool
		want    string
	}{
		{"accepted", false, "-A | -A -B | -A | -B | C -A -B"},
		{"refused", true, "-A | -A -B | -A | -B | C -A -B | -A | -B | C"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			orderClusters(t, func(t *testing.T, e *env) {
				rc := answering(t, func(i int, says string) int {
					switch {
					case i == 0 || i == 2 || i == 3:
						return http.StatusServiceUnavailable
					case i == 1, tc.refused && (about(says, "A") || about(says, "B")):
						return http.StatusRequestEntityTooLarge
					}
					return http.StatusOK
				})
				l := e.laneQ(e.hookPoint(t, rc.URL), "g")
				e.start(t, wopts{})
				m1 := l.add(t, l.msg("-A"))
				e.parked(t, m1)
				l.add(t, l.msg("-B"))
				waitFor(t, 30*time.Second, "the own part is queued", func() bool { return len(l.ownParts(t)) == 1 })
				own := l.ownParts(t)[0]
				e.parked(t, own)
				e.parked(t, m1)
				m3 := l.add(t, l.msg("C"))
				waitFor(t, 30*time.Second, "the third message", e.done(t, m3))
				if tc.refused {
					waitFor(t, 30*time.Second, "C alone", func() bool {
						ids := l.ownParts(t)
						return len(ids) == 2 && e.done(t, ids[0])() && e.done(t, ids[1])()
					})
					e.wantStatus(t, "the third message", m3, "failed")
					e.wantStatus(t, "A's message", m1, "failed")
					e.wantStatus(t, "B's own part", own, "failed")
				} else {
					e.wantStatus(t, "the third message", m3, "delivered")
					e.set(t, m1, setDue)
					e.set(t, own, setDue)
					waitFor(t, 30*time.Second, "the messages that were passed end", func() bool { return e.done(t, m1)() && e.done(t, own)() })
					e.wantSkipped(t, m1)
					e.wantSkipped(t, own)
				}
				rc.wantSaid(t, tc.want)
			})
		})
	}
}

// TestOrderRefusedWalkPastOwnPart (#790 code review r1 #1): the own part passes A's message, which waits again, and
// uses up its attempts at the busy receiver. The next message reads past it and past the refused job, so it
// tells A's end.
func TestOrderRefusedWalkPastOwnPart(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := answering(t, func(i int, _ string) int {
			return []int{http.StatusServiceUnavailable, http.StatusRequestEntityTooLarge, http.StatusServiceUnavailable, http.StatusServiceUnavailable, http.StatusOK}[min(i, 4)]
		})
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		e.start(t, wopts{})
		m1 := l.add(t, l.msg("-A"))
		e.parked(t, m1)
		l.add(t, l.msg("B"), func(j *notifytest.Job) { j.MaxAttempts = 1 })
		own := l.ownPart(t, 30*time.Second)
		e.wantStatus(t, "the own part", own, "failed")
		e.parked(t, m1)
		m3 := l.add(t, l.msg("C"))
		waitFor(t, 30*time.Second, "the third message", e.done(t, m3))
		e.wantStatus(t, "the third message", m3, "delivered")
		e.set(t, m1, setDue)
		waitFor(t, 30*time.Second, "A's message ends", e.done(t, m1))
		e.wantSkipped(t, m1)
		rc.wantSaid(t, "-A | B -A | -A | B | C -A")
	})
}

// TestOrderRefusedNothingTaken (#790, acceptance 2): a refused message that took nothing over fails as before.
func TestOrderRefusedNothingTaken(t *testing.T) {
	orderClusters(t, func(t *testing.T, e *env) {
		rc := newReceiver(t, status(http.StatusRequestEntityTooLarge))
		l := e.laneQ(e.hookPoint(t, rc.URL), "g")
		e.start(t, wopts{})
		m := l.add(t, l.msg("B", "-A"))
		waitFor(t, 30*time.Second, "the message", e.done(t, m))
		time.Sleep(2 * time.Second)
		rc.wantSaid(t, "B -A")
		e.wantStatus(t, "the message", m, "failed")
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1", uuid.UUID(e.org)); n != 1 {
			t.Errorf("%d jobs, want 1", n)
		}
	})
}
