//go:build itest

package notify_test

import (
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestWorkerLeadFirst (#776): the worker lists the alert the title names first, in a single message
// and in a digest's member, though the payload has it last of twelve; a webhook digest keeps the
// payload's order.
func TestWorkerLeadFirst(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			slackRc, hookRc := newReceiver(t, status(http.StatusOK)), newReceiver(t, status(http.StatusOK))
			cpSlack := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Name: "chat", UID: "chat",
				Hook: notifytest.Hook{Kind: "slack", URL: slackRc.URL + "/services/T000/B000/x"}})
			cpHook := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Name: "hook", UID: "hook", Hook: notifytest.Hook{URL: hookRc.URL}})
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_activation SET state = 'active', since = now()")
			e.start(t, wopts{})
			n := late(12)
			n.PauseCheckRules = &[]uuid.UUID{}
			id, _ := notifytest.Enqueue(t, e.db, e.org, cpSlack, notifytest.Job{Notification: *n, IntegrationKind: "slack"})
			waitFor(t, 30*time.Second, "the single message", e.done(t, id))
			other := digestMember(1)
			job, _ := e.digestJobOf(t, cpSlack, "slack", []notify.Notification{*n, other})
			waitFor(t, 30*time.Second, "the digest", e.done(t, job))
			hook, _ := e.digestJobOf(t, cpHook, "webhook", []notify.Notification{*n, other})
			waitFor(t, 30*time.Second, "the webhook digest", e.done(t, hook))
			posts := slackRc.all()
			if len(posts) != 2 || hookRc.count() != 1 {
				t.Fatalf("%d chat posts and %d webhook posts, want 2 and 1", len(posts), hookRc.count())
			}
			for i, p := range posts {
				first, second := strings.Index(string(p.body), "● Firing *Rule L*"), strings.Index(string(p.body), "● Firing *Rule A*")
				if first < 0 || second < first {
					t.Errorf("post %d: Rule L at %d, Rule A at %d, want the lead first: %s", i, first, second, p.body)
				}
			}
			body := hookRc.all()[0].body
			if got := jsonAt("alerts", 0, "labels", "alertname")(t, body); got != "Rule A" {
				t.Errorf("webhook digest alert 0 is %q, want the payload's first", got)
			}
		})
	}
}

// keyed gives each alert of n a rule and the dispatcher's alert key, and starts it 10 minutes ago, i
// seconds apart: the history (#576) records it, so the lookup of new alerts (#783) knows it.
func keyed(n *notify.Notification) notify.Notification {
	start := time.Now().UTC().Add(-10 * time.Minute).Truncate(time.Millisecond)
	for i := range n.Alerts {
		a := &n.Alerts[i]
		a.RuleID, a.StartsAt = uuid.New(), start.Add(time.Duration(i)*time.Second)
		fp, _ := hex.DecodeString(a.Fingerprint)
		a.Key = hex.EncodeToString(append(append([]byte{}, a.RuleID[:]...), fp...))
	}
	n.PauseCheckRules = &[]uuid.UUID{}
	return *n
}

// newNames are the alert names of a webhook body, or of a job's payload, whose alerts are marked new.
func newNames(t *testing.T, raw []byte) string {
	t.Helper()
	var b struct {
		Alerts []struct {
			Labels map[string]string
			New    bool
		}
	}
	if err := json.Unmarshal(raw, &b); err != nil {
		t.Fatalf("%v: %s", err, raw)
	}
	var out []string
	for _, a := range b.Alerts {
		if a.New {
			out = append(out, a.Labels["alertname"])
		}
	}
	return strings.Join(out, ",")
}

// knownThenBoth seeds a webhook contact point (uid snap), delivers Disk full alone to it, and returns the
// contact point and the notification of Disk full and API errors, not yet enqueued.
func (e *env) knownThenBoth(t *testing.T, url string) (uuid.UUID, notify.Notification) {
	t.Helper()
	cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{UID: "snap", Hook: notifytest.Hook{URL: url}})
	both := keyed(titled("firing", map[string]string{}, "Disk full", "API errors"))
	one := both
	one.Alerts = both.Alerts[:1]
	r := e.start(t, wopts{})
	id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: one})
	waitFor(t, 30*time.Second, "the first message", e.done(t, id))
	r.stop()
	return cp, both
}

// TestNewLookupFailure (#783 §3): with the history locked by another session, the lookup gives up within
// its second, is counted and logged, and the message goes out with the plain title and no mark.
func TestNewLookupFailure(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusOK))
			cp, both := e.knownThenBoth(t, rc.URL)
			var mu sync.Mutex
			var began, ended time.Time
			release := storetest.InTx(t, e.tdb.SuperURL, "LOCK TABLE alert_notifications IN ACCESS EXCLUSIVE MODE")
			w := e.start(t, wopts{at: func(p notify.HookPoint, _ *notify.HookInfo) bool {
				mu.Lock()
				defer mu.Unlock()
				switch p {
				case notify.HookNewLookup:
					began = time.Now()
				case notify.HookLoadTemplates:
					ended = time.Now()
				}
				return true
			}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: both})
			failed := func() bool { return metric(t, w.reg, "dash_alerting_new_lookup_failed_total", nil) == 1 }
			end := time.Now().Add(20 * time.Second)
			for !failed() && time.Now().Before(end) {
				time.Sleep(10 * time.Millisecond)
			}
			counted := failed()
			release()
			if !counted {
				t.Fatal("no failed lookup is counted")
			}
			waitFor(t, 30*time.Second, "the message", e.done(t, id))
			body := rc.all()[1].body
			if got := jsonAt("title")(t, body); got != "● Firing (2): Disk full + 1 more · SEV3" || newNames(t, body) != "" {
				t.Errorf("title %q, new %q; want today's title and no mark", got, newNames(t, body))
			}
			mu.Lock()
			defer mu.Unlock()
			if d := ended.Sub(began); d > 1200*time.Millisecond {
				t.Errorf("the failed lookup held the message for %v, want at most 1.2 s", d)
			}
			if !strings.Contains(string(e.logs.Bytes()), `"alerting_new_lookup_failed"`) {
				t.Error("the failure is not logged")
			}
		})
	}
}

// TestNewLookupBlocksNoOther (#783 §3): while one job is held inside its lookup, another job of the same
// organisation is delivered: the lookup holds none of the organisation's locks.
func TestNewLookupBlocksNoOther(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusOK))
			cp, both := e.knownThenBoth(t, rc.URL)
			hooks := newOnJob()
			held, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			free := func() { once.Do(func() { close(release) }) }
			hooks.calls[notify.HookNewLookup] = func(n int, _ *notify.HookInfo) {
				if n == 1 {
					close(held)
					<-release
				}
			}
			first, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: both})
			hooks.set(first)
			e.start(t, wopts{at: hooks.at})
			t.Cleanup(free) // before the worker's stop
			select {
			case <-held:
			case <-time.After(20 * time.Second):
				t.Fatal("the job did not reach its lookup")
			}
			second, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: both})
			waitFor(t, 30*time.Second, "the second job", e.done(t, second))
			if s := e.job(t, first).status; s != "pending" {
				t.Errorf("the held job is %s", s)
			}
			free()
			waitFor(t, 30*time.Second, "the held job", e.done(t, first))
			for _, id := range []uuid.UUID{first, second} {
				if s := e.job(t, id).status; s != "delivered" {
					t.Errorf("job %s is %s, want delivered", id, s)
				}
			}
		})
	}
}

// TestNewMarksAfterRerun (#783 §3): a contact point saved while the message loads makes the worker load
// it twice; the marks are in the body it sends and in the payload it stores all the same.
func TestNewMarksAfterRerun(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusOK))
			cp, both := e.knownThenBoth(t, rc.URL)
			hooks := newOnJob()
			hooks.calls[notify.HookLoadTemplates] = func(n int, _ *notify.HookInfo) {
				if n == 1 {
					notifytest.UpdateContactPoint(t, e.db, e.sec, e.org, cp, "snap", notifytest.ContactPoint{UID: "snap", Hook: notifytest.Hook{URL: rc.URL}})
				}
			}
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: both})
			hooks.set(id)
			e.start(t, wopts{at: hooks.at})
			waitFor(t, 30*time.Second, "the message", e.done(t, id))
			if n := hooks.count(notify.HookLoadTemplates); n != 2 {
				t.Fatalf("%d loads, want 2", n)
			}
			body := rc.all()[1].body
			payload := storetest.QueryString(t, e.tdb.SuperURL, "SELECT payload::text FROM delivery_jobs WHERE id = $1", id)
			if b, p := newNames(t, body), newNames(t, []byte(payload)); b != "API errors" || p != "API errors" {
				t.Errorf("new in the body %q, in the stored payload %q; want API errors in both", b, p)
			}
			if got := jsonAt("title")(t, body); got != "● Firing (2): API errors (new) + 1 more · SEV3" {
				t.Errorf("title %q", got)
			}
		})
	}
}

// TestResolvedLooksUpToo (#783 code review r1 #1): a resolved message does the same lookup as a firing
// one, so that it gets no head start on the firing message of its group when both are waiting.
func TestResolvedLooksUpToo(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusOK))
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Hook: notifytest.Hook{URL: rc.URL}})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: keyed(titled("resolved", map[string]string{}, "Disk full"))})
			hooks := newOnJob()
			hooks.set(id)
			e.start(t, wopts{at: hooks.at})
			waitFor(t, 30*time.Second, "the message", e.done(t, id))
			if n := hooks.count(notify.HookNewLookup); n != 1 {
				t.Errorf("%d lookups, want 1", n)
			}
			if body := rc.all()[0].body; newNames(t, body) != "" || jsonAt("title")(t, body) != "✓ Resolved: Disk full · SEV3" {
				t.Errorf("body %s, want the resolved title and no mark", body)
			}
		})
	}
}

// TestNewInDigestAfterStateChange (#783 code review r1 #2): in one digest API errors, known, changes to
// NoData, repeats (the dispatcher has dropped its earlier episode by then) and changes back: one run,
// never new. Disk full, known, resolves and fires again: a new run, new in the second member only.
func TestNewInDigestAfterStateChange(t *testing.T) {
	t.Parallel()
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(http.StatusOK))
			cp, both := e.knownThenBoth(t, rc.URL)
			r := e.start(t, wopts{})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: both})
			waitFor(t, 30*time.Second, "the message of both", e.done(t, id))
			r.stop()
			s1 := both.Alerts[1].StartsAt
			s2, s3 := s1.Add(time.Minute), s1.Add(2*time.Minute)
			member := func(diskStart, apiStart time.Time, apiRun *time.Time) notify.Notification {
				m := both
				m.Alerts = []notify.Alert{both.Alerts[0], both.Alerts[1]}
				m.Alerts[0].StartsAt = diskStart
				m.Alerts[1].StartsAt, m.Alerts[1].RunStart = apiStart, apiRun
				return m
			}
			d1 := both.Alerts[0].StartsAt
			job, _ := e.digestJobOf(t, cp, "webhook", []notify.Notification{
				member(d1, s2, &s1), member(d1.Add(5*time.Minute), s2, nil), member(d1.Add(5*time.Minute), s3, &s2)})
			e.start(t, wopts{})
			waitFor(t, 30*time.Second, "the digest", e.done(t, job))
			payload := storetest.QueryString(t, e.tdb.SuperURL, "SELECT payload::text FROM delivery_jobs WHERE id = $1", job)
			var p struct {
				Digest struct{ Members []json.RawMessage }
			}
			if err := json.Unmarshal([]byte(payload), &p); err != nil || len(p.Digest.Members) != 3 {
				t.Fatalf("payload %s: %v", payload, err)
			}
			for i, want := range []string{"", "Disk full", "Disk full"} {
				if got := newNames(t, p.Digest.Members[i]); got != want {
					t.Errorf("member %d: %q new, want %q", i+1, got, want)
				}
			}
		})
	}
}
