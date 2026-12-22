//go:build itest

package notify_test

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"sort"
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

// The frozen membership and outcome of notification jobs (#576 §4.3): the worker writes a job's
// log row and one member per alert its frozen body carries, in the transaction that freezes the
// body; the delivery_jobs trigger keeps the log's outcome current under any binary.

// keyedFixture is Fixture(n) with each alert keyed as the dispatcher keys it (rule id ‖
// labels_hash) and its episode state label.
func keyedFixture(n int) notify.Notification {
	out := notifytest.Fixture(n)
	rule := uuid.New()
	for i := range out.Alerts {
		a := &out.Alerts[i]
		a.RuleID = rule
		fp, _ := hex.DecodeString(a.Fingerprint)
		a.Key = hex.EncodeToString(append(append([]byte{}, rule[:]...), fp...))
		a.Labels["pulsus_state"] = "firing"
	}
	return out
}

// logRow is a job's notification_job_log row as text: outcome, attempts, alerts, truncated and
// whether finished_at is set.
type logRow struct {
	outcome            string
	attempts           int64
	alerts, truncated  int64
	finished           bool
	finishedAt, frozen string
}

func (e *env) logOf(t *testing.T, job uuid.UUID) (logRow, bool) {
	t.Helper()
	rs := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT outcome, attempts::text, alerts::text, truncated::text, (finished_at IS NOT NULL)::text,
		coalesce(extract(epoch FROM finished_at)::text, ''), extract(epoch FROM frozen_at)::text FROM notification_job_log WHERE job_id = $1`, job)
	if len(rs) == 0 {
		return logRow{}, false
	}
	r := rs[0]
	var l logRow
	l.outcome, l.finished, l.finishedAt, l.frozen = r[0], r[4] == "true", r[5], r[6]
	l.attempts = atoi(r[1])
	l.alerts, l.truncated = atoi(r[2]), atoi(r[3])
	return l, true
}

func atoi(s string) int64 {
	var n int64
	for _, c := range s {
		n = n*10 + int64(c-'0')
	}
	return n
}

// members are a job's member fingerprints (hex of labels_hash), sorted.
func (e *env) members(t *testing.T, job uuid.UUID) []string {
	t.Helper()
	var out []string
	for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT encode(labels_hash, 'hex') FROM alert_notifications WHERE job_id = $1", job) {
		out = append(out, r[0])
	}
	sort.Strings(out)
	return out
}

// TestFirstFreeze (#576 §3.3, review r4 #3): with the worker held at hookBeforeMark, another
// transaction already sees the job's frozen body, its members and its log row (retrying, 0
// attempts); once released the trigger moves the log to delivered with 1 attempt.
func TestFirstFreeze(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 2, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: keyedFixture(3)})
			held, release := make(chan struct{}), make(chan struct{})
			var heldOnce, releaseOnce sync.Once
			e.start(t, wopts{workers: 1, at: func(p notify.HookPoint, _ *notify.HookInfo) bool {
				if p == notify.HookBeforeMark {
					heldOnce.Do(func() { close(held) })
					<-release
				}
				return true
			}})
			// Released before the worker's shutdown (cleanups run last first), also on a failure.
			free := func() { releaseOnce.Do(func() { close(release) }) }
			t.Cleanup(free)
			select {
			case <-held:
			case <-time.After(30 * time.Second):
				t.Fatal("the worker did not reach hookBeforeMark")
			}
			if j := e.job(t, id); len(j.body) == 0 {
				t.Error("the body is not committed before the mark")
			}
			if m := e.members(t, id); len(m) != 3 {
				t.Errorf("%d members committed before the mark, want 3", len(m))
			}
			l, ok := e.logOf(t, id)
			if !ok || l.outcome != "retrying" || l.attempts != 0 || l.alerts != 3 || l.truncated != 0 || l.finished {
				t.Errorf("log %+v (%v) before the mark, want retrying with 0 attempts", l, ok)
			}
			free()
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			if l, _ := e.logOf(t, id); l.outcome != "delivered" || l.attempts != 1 || !l.finished {
				t.Errorf("log %+v after the send, want delivered with 1 attempt", l)
			}
		})
	}
}

// TestGroupKeyFirstUseOneConn (review r3 #4): on a pool of one connection, the first notification
// of an organisation without a group key creates it in the delivery transaction (no second
// connection) and freezes its membership there: no deadlock, the body arrives, the job ends
// delivered.
func TestGroupKeyFirstUseOneConn(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM secrets WHERE field = 'notify.group-key'"); n != 0 {
				t.Fatalf("%d group keys before the first notification", n)
			}
			one, err := store.Open(itestCtx(t), e.tdb.AppURL, 1)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(one.Close)
			rc := newReceiver(t, status(200))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 2, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: keyedFixture(2)})
			e.start(t, wopts{workers: 1, db: one})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			if j := e.job(t, id); j.status != "delivered" || rc.count() != 1 {
				t.Errorf("job %+v with %d requests, want delivered once", j, rc.count())
			}
			if m := e.members(t, id); len(m) != 2 {
				t.Errorf("%d members, want 2", len(m))
			}
		})
	}
}

// TestMembershipActual (#576 §4.3): the same four firing alerts through webhooks with maxAlerts 2
// and 5: each job's members are exactly the fingerprints its receiver got (2 and 4), and the log
// counts the 2 and 0 alerts the selection dropped.
func TestMembershipActual(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			n := keyedFixture(4)
			type sink struct {
				rc  *receiver
				job uuid.UUID
			}
			var sinks []sink
			for _, maxAlerts := range []int{2, 5} {
				rc := newReceiver(t, status(200))
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 2,
					Hook: notifytest.Hook{URL: rc.URL + "/hook", MaxAlerts: maxAlerts}})
				id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
				sinks = append(sinks, sink{rc, id})
			}
			e.start(t, wopts{})
			for i, s := range sinks {
				waitFor(t, 30*time.Second, "the job to finish", e.done(t, s.job))
				var body struct {
					Alerts []struct {
						Fingerprint string `json:"fingerprint"`
					} `json:"alerts"`
				}
				reqs := s.rc.all()
				if len(reqs) != 1 || json.Unmarshal(reqs[0].body, &body) != nil {
					t.Fatalf("job %d: %d requests", i, len(reqs))
				}
				var sent []string
				for _, a := range body.Alerts {
					sent = append(sent, a.Fingerprint)
				}
				sort.Strings(sent)
				if got := e.members(t, s.job); strings.Join(got, ",") != strings.Join(sent, ",") {
					t.Errorf("job %d members %v, want the body's fingerprints %v", i, got, sent)
				}
				l, _ := e.logOf(t, s.job)
				if want := []int64{2, 0}[i]; l.alerts != 4 || l.truncated != want {
					t.Errorf("job %d log alerts %d truncated %d, want 4 and %d", i, l.alerts, l.truncated, want)
				}
			}
			if a, b := len(e.members(t, sinks[0].job)), len(e.members(t, sinks[1].job)); a != 2 || b != 4 {
				t.Errorf("members %d and %d, want 2 and 4", a, b)
			}
		})
	}
}

// attemptRows are a job's sends as the attempts route reads them: attempt ≥ 1 from its log row's
// time on, oldest first ("attempt:code").
func (e *env) attemptRows(t *testing.T, job uuid.UUID) []string {
	t.Helper()
	var out []string
	for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, `SELECT d.attempt::text || ':' || coalesce(d.response_code::text, '-') || ':' || d.status
		FROM notification_deliveries d JOIN notification_job_log l ON l.job_id = d.job_id
		WHERE d.job_id = $1 AND d.attempt > 0 AND d.at >= l.at ORDER BY d.at, d.id`, job) {
		out = append(out, r[0])
	}
	return out
}

// TestOutcomeDurable (ADR-0074): the log's outcome follows the job to its end and survives the
// job's prune. (a) A Retry-After beyond the lifetime expires the job after one attempt (the
// receiver's 429); (b) an unknown outcome is retrying until the resend delivers; (c) a job whose
// workers were down until 9 days past its expires_at ends expired with that late finish time.
func TestOutcomeDurable(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			// (a)
			ra := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Retry-After", "86400")
				w.WriteHeader(http.StatusTooManyRequests)
			})
			cpa := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: ra.URL + "/hook"}})
			ja, _ := notifytest.Enqueue(t, e.db, e.org, cpa, notifytest.Job{Notification: keyedFixture(1), Lifetime: time.Hour})
			w := e.start(t, wopts{})
			waitFor(t, 30*time.Second, "(a) to finish", e.done(t, ja))
			w.stop()
			if l, _ := e.logOf(t, ja); l.outcome != "expired" || l.attempts != 1 || !l.finished {
				t.Errorf("(a) log %+v, want expired after 1 attempt", l)
			}
			if got := e.attemptRows(t, ja); len(got) != 1 || !strings.HasPrefix(got[0], "1:429:") {
				t.Errorf("(a) attempts %v, want one, numbered 1, with the receiver's 429", got)
			}
			// (b)
			rb := newReceiver(t, status(200))
			idb, _ := e.oneSecond(t, rb, 5, notifytest.Job{Notification: keyedFixture(1)})
			var a *running
			a = e.start(t, wopts{workers: 1, at: killAt(notify.HookAfterSend, 1, func() { a.kill() })})
			waitFor(t, 30*time.Second, "(b) the first send", func() bool { return rb.count() == 1 })
			if l, _ := e.logOf(t, idb); l.outcome != "retrying" || l.finished {
				t.Errorf("(b) log %+v while the outcome is unknown, want retrying", l)
			}
			b := e.start(t, wopts{})
			waitFor(t, claimWait, "(b) to finish", e.done(t, idb))
			b.stop()
			a.stop()
			if l, _ := e.logOf(t, idb); l.outcome != "delivered" || l.attempts != 2 || !l.finished {
				t.Errorf("(b) log %+v, want delivered after 2 attempts", l)
			}
			// (c) frozen and retried once, then no worker until 9 days past expires_at.
			rcv := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Retry-After", "600") // or the six attempts are over before the worker stops
				w.WriteHeader(http.StatusServiceUnavailable)
			})
			cpc := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{URL: rcv.URL + "/hook"}})
			jc, _ := notifytest.Enqueue(t, e.db, e.org, cpc, notifytest.Job{Notification: keyedFixture(1), Lifetime: time.Hour})
			cw := e.start(t, wopts{workers: 1, poll: time.Second})
			waitFor(t, 30*time.Second, "(c) the first attempt", func() bool { return rcv.count() >= 1 })
			cw.stop()
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET expires_at = now() - interval '9 days', due_at = now(), claim_expires_at = NULL WHERE id = $1", jc)
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "(c) to finish", e.done(t, jc))
			lc, _ := e.logOf(t, jc)
			if lc.outcome != "expired" || !lc.finished || lc.attempts < 1 {
				t.Errorf("(c) log %+v, want expired with its late finish", lc)
			}
			late := storetest.QueryInt(t, e.tdb.SuperURL, `SELECT count(*) FROM notification_job_log l JOIN delivery_jobs j ON j.id = l.job_id
				WHERE l.job_id = $1 AND l.finished_at >= j.expires_at + interval '9 days'`, jc)
			if late != 1 {
				t.Error("(c) finished_at is not the late finish")
			}
			before := map[uuid.UUID]logRow{}
			for _, id := range []uuid.UUID{ja, idb, jc} {
				before[id], _ = e.logOf(t, id)
			}
			if _, err := notify.PruneJobs(context.Background(), e.db, 0); err != nil {
				t.Fatal(err)
			}
			if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs WHERE id IN ($1, $2, $3)", ja, idb, jc); n != 0 {
				t.Fatalf("%d jobs left after the prune", n)
			}
			for id, l := range before {
				if after, ok := e.logOf(t, id); !ok || after != l {
					t.Errorf("job %v log %+v after the prune, want unchanged %+v", id, after, l)
				}
			}
		})
	}
}

// TestSlackMembershipKept (#576 review r2 R2-3): a Slack message whose text runs past the ten
// sections is rendered again over the alerts that fit: of 13 alerts whose lines each fill a
// section, the frozen message names the first 10, those 10 are the job's members, and the log
// counts 3 truncated.
func TestSlackMembershipKept(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			text, _ := json.Marshal(map[string]string{"text": "{{ range .Alerts }}{{ .Fingerprint }} " + strings.Repeat("x", 2900) + "\n{{ end }}"})
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 2,
				Hook: notifytest.Hook{Kind: "slack", URL: rc.URL + "/services/x"}, Templates: string(text)})
			n := keyedFixture(13)
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, IntegrationKind: "slack"})
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			reqs := rc.all()
			if len(reqs) != 1 {
				t.Fatalf("%d requests, want 1; job %+v", len(reqs), e.job(t, id))
			}
			var named []string
			for _, a := range n.Alerts {
				if strings.Contains(string(reqs[0].body), a.Fingerprint) {
					named = append(named, a.Fingerprint)
				}
			}
			sort.Strings(named)
			members := e.members(t, id)
			if len(named) != 10 || strings.Join(members, ",") != strings.Join(named, ",") {
				t.Errorf("the message names %d alerts %v, members %v; want the same 10", len(named), named, members)
			}
			if j := e.job(t, id); string(j.body) != string(reqs[0].body) {
				t.Error("the frozen body is not the message sent")
			}
			if l, _ := e.logOf(t, id); l.alerts != 13 || l.truncated != 3 || l.outcome != "delivered" {
				t.Errorf("log %+v, want 13 alerts, 3 truncated, delivered", l)
			}
		})
	}
}

// TestSlackMembershipCountTemplate (#576 review r3 R3-2): a text template that branches on the
// number of alerts (compact at 12, a section-filling line per alert otherwise) overflows the ten
// sections at 13 alerts, and also at 11, but fits at 12: the worker keeps 12 (the longest prefix
// that fits, searched downward; a binary search would keep 10), the frozen body names those 12,
// they are the 12 members, and 1 is truncated.
func TestSlackMembershipCountTemplate(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			long := strings.Repeat("x", 2900)
			text, _ := json.Marshal(map[string]string{"text": "{{ if eq (len .Alerts) 12 }}{{ range .Alerts }}{{ .Fingerprint }}\n{{ end }}" +
				"{{ else }}{{ range .Alerts }}{{ .Fingerprint }} " + long + "\n{{ end }}{{ end }}"})
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 2,
				Hook: notifytest.Hook{Kind: "slack", URL: rc.URL + "/services/x"}, Templates: string(text)})
			n := keyedFixture(13)
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n, IntegrationKind: "slack"})
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the job to finish", e.done(t, id))
			j := e.job(t, id)
			if fb := storetest.QueryString(t, e.tdb.SuperURL, "SELECT coalesce(template_fallback, '') FROM delivery_jobs WHERE id = $1", id); fb != "" {
				t.Fatalf("the text override fell back (%s)", fb)
			}
			if j.status != "delivered" {
				t.Fatalf("job %+v, want delivered", j)
			}
			var named []string
			for _, a := range n.Alerts {
				if strings.Contains(string(j.body), a.Fingerprint) {
					named = append(named, a.Fingerprint)
				}
			}
			sort.Strings(named)
			members := e.members(t, id)
			if len(named) != 12 || strings.Join(members, ",") != strings.Join(named, ",") {
				t.Errorf("the frozen body names %d alerts %v, members %v; want the same 12", len(named), named, members)
			}
			if l, _ := e.logOf(t, id); l.alerts != 13 || l.truncated != 1 {
				t.Errorf("log %+v, want 13 alerts and 1 truncated", l)
			}
		})
	}
}
