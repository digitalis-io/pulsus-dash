//go:build itest

package notify_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/mail"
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

// The short form of a refused digest (#806, T16-015): a digest that its receiver refuses for its content or size is
// sent once more, with a line for each notification.

// shortOf is the job of a refused digest's short form.
func shortOf(job uuid.UUID) uuid.UUID {
	h := sha256.Sum256(append([]byte("ds1"), job[:]...))
	var u uuid.UUID
	copy(u[:], h[:16])
	return u
}

// shortMembers are n members g1 to gn, collected now, of firing alerts m1 to mn.
func shortMembers(n int) []notify.Notification {
	at := time.Now().UTC()
	out := make([]notify.Notification, 0, n)
	for i := range n {
		m := digestMember(i + 1)
		m.CollectedAt = &at
		out = append(out, m)
	}
	return out
}

// news queues a single message of group g to the contact point: it lists alerts.
func (e *env) news(t *testing.T, cp uuid.UUID, g string, alerts ...notify.Alert) uuid.UUID {
	t.Helper()
	id := uuid.New()
	if alerts == nil {
		alerts = []notify.Alert{}
	}
	b, err := json.Marshal(notify.Notification{V: 1, GroupKey: g, Status: "resolved", RouteID: "default", Reason: "change", RoutePath: []string{"default"},
		GroupLabels: map[string]string{}, CommonLabels: map[string]string{}, CommonAnnotations: map[string]string{}, PauseCheckRules: &[]uuid.UUID{}, Alerts: alerts})
	if err != nil {
		t.Fatal(err)
	}
	if err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
		_, err := tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{{ID: id, IdemKey: sha256.Sum256(id[:]), ContactPointID: cp, IntegrationUID: "hook",
			IntegrationKind: "webhook", Kind: "notification", MaxAttempts: 6, TimeoutMs: 10000, Lifetime: time.Hour, Fencing: 1, Payload: b,
			OrderKey: notify.OrderKey(cp, "hook", g)}})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return id
}

// hookSaid is a webhook's body: its title, status and text, and its alerts as "firing m1".
type hookSaid struct {
	Title, Status, Message string
	TruncatedAlerts        int
	Alerts                 []struct {
		Status, Fingerprint, GeneratorURL string
		Labels, Annotations               map[string]string
	}
}

func saidOf(t *testing.T, body []byte) hookSaid {
	t.Helper()
	var s hookSaid
	if err := json.Unmarshal(body, &s); err != nil {
		t.Fatalf("body %.200q: %v", body, err)
	}
	return s
}

func (s hookSaid) names() string {
	var out []string
	for _, a := range s.Alerts {
		out = append(out, a.Status+" "+a.Labels["alertname"])
	}
	return strings.Join(out, ", ")
}

// digestPoint is a webhook contact point and rc's address with the limits active.
func (e *env) digestPoint(t *testing.T, url string, maxAlerts int) uuid.UUID {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_activation SET state = 'active', since = now()")
	return notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Hook: notifytest.Hook{URL: url, MaxAlerts: maxAlerts}})
}

func (e *env) jobCount(t *testing.T) int64 {
	t.Helper()
	return storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM delivery_jobs")
}

func eachCluster(t *testing.T, name string, f func(t *testing.T, e *env)) {
	t.Helper()
	for _, c := range storetest.Clusters(t) {
		t.Run(name+"/"+c.Name, func(t *testing.T) { f(t, newEnv(t, c)) })
	}
}

// TestDigestShortBody: the short form of 100 groups of 20 alerts, with the longest names, in each kind: every group has its
// line, nothing is cut, and what a receiver may refuse in a value is gone.
func TestDigestShortBody(t *testing.T) {
	long, evil := strings.Repeat("警", 100), "a\x1b\"<@here>&\U0001F600"
	alerts := func(m *notify.Notification, name string) {
		a := m.Alerts[0]
		m.Alerts, m.GroupLabels = nil, map[string]string{"alertname": name, "cluster": name, "zone": name}
		for i := range 20 {
			b := a
			b.Labels = map[string]string{"alertname": name, "severity": name, "pulsus_state": "firing", "pod": "secret-pod"}
			b.Annotations = map[string]string{"description": strings.Repeat("x", 500)}
			b.Key, b.Fingerprint = a.Key[:46]+fmt.Sprintf("%02x", i), fmt.Sprintf("%s%02x", a.Fingerprint[:14], i)
			b.GeneratorURL = "https://dash.example.test/alerting/rules/01890000-0000-7000-8000-000000000001"
			if i%10 == 9 {
				end := a.StartsAt.Add(time.Minute)
				b.Status, b.EndsAt = "resolved", &end
			}
			m.Alerts = append(m.Alerts, b)
		}
	}
	queue := func(t *testing.T, e *env, cp uuid.UUID, kind, name string) {
		t.Helper()
		ms := shortMembers(100)
		for i := range ms {
			alerts(&ms[i], name)
		}
		job, _ := e.digestJobOf(t, cp, kind, ms)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET payload = jsonb_set(payload, '{digest,short}', '\"receiver answered HTTP 413\"') WHERE id = $1", job)
	}
	for _, name := range []string{long, evil} {
		for _, k := range []struct {
			kind string
			most int
		}{{"webhook", 64 << 10}, {"slack", 30_000}, {"teams", 24_000}, {"email", 96 << 10}} {
			eachCluster(t, k.kind+fmt.Sprint(len(name)), func(t *testing.T, e *env) {
				rc := newReceiver(t, status(http.StatusOK))
				hook := notifytest.Hook{Kind: k.kind, URL: rc.URL}
				var smtp *notifytest.SMTPServer
				if k.kind == "email" {
					smtp = notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
					hook = notifytest.Hook{Kind: "email", Email: map[string]any{"host": "127.0.0.1", "port": int(smtp.Port), "security": "none",
						"from": "alerts@example.test", "to": []any{"ops@example.test"}}}
				}
				cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Hook: hook})
				queue(t, e, cp, k.kind, name)
				e.start(t, wopts{})
				var body []byte
				if smtp != nil {
					body = []byte(smtp.WaitData(t, 1, 20*time.Second)[0])
				} else {
					waitFor(t, 20*time.Second, "the message", func() bool { return rc.count() == 1 })
					body = rc.all()[0].body
				}
				t.Logf("%s: %d bytes", k.kind, len(body))
				if len(body) > k.most {
					t.Errorf("%d bytes, want at most %d", len(body), k.most)
				}
				text := string(body)
				if smtp != nil {
					text = mailText(t, body)
				}
				for i := 1; i <= 100; i++ {
					if !strings.Contains(text, fmt.Sprintf("[%d] 18 firing, 2 ended: ", i)) {
						t.Fatalf("group %d has no line", i)
					}
				}
				for _, bad := range []string{"@here", "<", "\U0001F600", "secret-pod", "xxxxx", `\u001b`} {
					if at := strings.Index(text, "[1] "); strings.Contains(text[at:], bad) {
						t.Errorf("the lines have %q", bad)
					}
				}
				if k.kind != "webhook" {
					return
				}
				s := saidOf(t, body)
				if s.Title != "Digest: 100 notifications (short)" || s.Status != "firing" || !strings.Contains(s.Message, "receiver answered HTTP 413") {
					t.Errorf("title %q status %q", s.Title, s.Status)
				}
				if len(s.Alerts) != 140 || s.TruncatedAlerts != 1860 || s.Alerts[139].Status != "resolved" {
					t.Errorf("%d alerts, %d truncated, the last %q; want 140 of the 200 that ended, 1860", len(s.Alerts), s.TruncatedAlerts, s.Alerts[len(s.Alerts)-1].Status)
				}
				for _, a := range s.Alerts {
					if len(a.Labels) != 2 || len(a.Annotations) != 0 || a.Fingerprint == "" || a.GeneratorURL == "" {
						t.Fatalf("alert %+v: want its identity, link and two labels", a)
					}
				}
			})
		}
	}
}

// mailText is the plain text part of a mail.
func mailText(t *testing.T, raw []byte) string {
	t.Helper()
	m, err := mail.ReadMessage(strings.NewReader(string(raw)))
	if err != nil {
		t.Fatal(err)
	}
	_, ps, err := mime.ParseMediaType(m.Header.Get("Content-Type"))
	if err != nil {
		t.Fatal(err)
	}
	p, err := multipart.NewReader(m.Body, ps["boundary"]).NextRawPart()
	if err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(p)
	if err != nil {
		t.Fatal(err)
	}
	if strings.EqualFold(p.Header.Get("Content-Transfer-Encoding"), "base64") {
		if b, err = base64.StdEncoding.DecodeString(strings.NewReplacer("\r", "", "\n", "").Replace(string(b))); err != nil {
			t.Fatal(err)
		}
	}
	return string(b)
}

// TestDigestShortRetry (review r2 #1): the short form of three groups gets a 503, and then one group has news. The other two still
// arrive: the body is made anew, under the same key. Without news the stored body is sent again; when all three
// have news, nothing is.
func TestDigestShortRetry(t *testing.T) {
	for _, tc := range []struct {
		name  string
		news  []string
		last  string
		state string
	}{
		{"one", []string{"g1"}, "firing m2, firing m3", "delivered"},
		{"none", nil, "firing m1, firing m2, firing m3", "delivered"},
		{"all", []string{"g1", "g2", "g3"}, "", "expired"},
	} {
		eachCluster(t, tc.name, func(t *testing.T, e *env) {
			rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
				switch i {
				case 0:
					w.WriteHeader(http.StatusRequestEntityTooLarge)
				case 1:
					w.Header().Set("Retry-After", "600")
					w.WriteHeader(http.StatusServiceUnavailable)
				}
			})
			cp := e.digestPoint(t, rc.URL, 0)
			job, _ := e.digestJobOf(t, cp, "webhook", shortMembers(3))
			w := e.start(t, wopts{})
			waitFor(t, 15*time.Second, "the short form's 503", func() bool { return rc.count() == 2 })
			short := shortOf(job)
			waitFor(t, 15*time.Second, "the retry", func() bool { return e.job(t, short).attempt == 1 && !e.job(t, short).claimed })
			w.stop()
			var ids []uuid.UUID
			for _, g := range tc.news {
				ids = append(ids, e.news(t, cp, g))
			}
			// The news still waits: it counts all the same.
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET due_at = now() + interval '1 hour' WHERE id = ANY($1::uuid[])", ids)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET due_at = now() WHERE id = $1", short)
			e.start(t, wopts{})
			waitFor(t, 15*time.Second, "the end of the short form", e.done(t, short))
			if s := e.job(t, short); s.status != tc.state {
				t.Errorf("the short form ended %s (%s), want %s", s.status, s.lastErr, tc.state)
			}
			rs := rc.all()
			if tc.last == "" {
				// Replaced, not failed (code review r1 #3): the history can say why, and no failure is logged.
				if d := e.rows(t, short); len(d) == 0 || !slices.ContainsFunc(d, func(r row) bool { return r.status == "expired" && r.reason == "superseded" }) {
					t.Errorf("attempt rows %+v, want a decision that a newer message replaced it", d)
				}
				if !strings.Contains(string(e.logs.Bytes()), "alerting_delivery_superseded") {
					t.Error("no alerting_delivery_superseded in the log")
				}
				if len(rs) != 2 {
					t.Fatalf("%d requests, want 2", len(rs))
				}
				return
			}
			if len(rs) != 3 {
				t.Fatalf("%d requests, want 3", len(rs))
			}
			if got := saidOf(t, rs[2].body).names(); got != tc.last {
				t.Errorf("the retry said %q, want %q", got, tc.last)
			}
			if a, b := rs[1].header.Get("Idempotency-Key"), rs[2].header.Get("Idempotency-Key"); a != b {
				t.Errorf("keys %s and %s, want one", a, b)
			}
			if same := string(rs[1].body) == string(rs[2].body); same != (tc.news == nil) {
				t.Errorf("the same body again: %v", same)
			}
		})
	}
}

// TestDigestShortStatus (review r2 #2): the news makes every alert that fires old, and an end that nobody told is left: the
// short form is a resolved one.
func TestDigestShortStatus(t *testing.T) {
	eachCluster(t, "ended", func(t *testing.T, e *env) {
		rc := newReceiver(t, codes(http.StatusRequestEntityTooLarge, http.StatusOK))
		cp := e.digestPoint(t, rc.URL, 0)
		ms := shortMembers(2)
		end := time.Now().UTC()
		gone := digestMember(9).Alerts[0]
		gone.Status, gone.EndsAt = "resolved", &end
		ms[0].Alerts = append(ms[0].Alerts, gone)
		e.digestJobOf(t, cp, "webhook", ms)
		for _, id := range []uuid.UUID{e.news(t, cp, "g1", ms[0].Alerts[0]), e.news(t, cp, "g2")} {
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET due_at = now() + interval '1 hour' WHERE id = $1", id)
		}
		e.start(t, wopts{})
		waitFor(t, 15*time.Second, "both requests", func() bool { return rc.count() == 2 })
		if s := saidOf(t, rc.all()[1].body); s.Status != "resolved" || s.names() != "resolved m9" || s.Title != "Digest: 1 notification (short)" {
			t.Errorf("%q, status %q, said %q; want one notification, resolved, m9", s.Title, s.Status, s.names())
		}
	})
}

// TestDigestShortLater: the refusal comes to a later worker, after a 503, for a digest that was split: the short form has the two
// members of the body, and the remainder stays as it is.
func TestDigestShortLater(t *testing.T) {
	eachCluster(t, "split", func(t *testing.T, e *env) {
		rc := newReceiver(t, func(i int, w http.ResponseWriter, _ *http.Request) {
			if i == 0 {
				w.Header().Set("Retry-After", "600")
			}
			w.WriteHeader([]int{http.StatusServiceUnavailable, http.StatusRequestEntityTooLarge, http.StatusOK}[min(i, 2)])
		})
		cp := e.digestPoint(t, rc.URL, 2)
		job, _ := e.digestJobOf(t, cp, "webhook", shortMembers(5))
		w := e.start(t, wopts{})
		waitFor(t, 15*time.Second, "the 503", func() bool { return e.job(t, job).attempt == 1 && !e.job(t, job).claimed })
		w.stop()
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET digest_due_at = now() WHERE id = $1", job)
		e.start(t, wopts{})
		waitFor(t, 20*time.Second, "the short form", func() bool { return rc.count() == 3 })
		if s := saidOf(t, rc.all()[2].body); s.names() != "firing m1, firing m2" || s.Title != "Digest: 2 notifications (short)" {
			t.Errorf("%q said %q, want m1 and m2", s.Title, s.names())
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM notify_digest_members WHERE digest_id = $1", remainderOf(job)); n != 3 {
			t.Errorf("the remainder has %d members, want 3", n)
		}
	})
}

// TestDigestShortCrash: the worker dies while it records the refusal: the same body is refused again, and there is one short form.
func TestDigestShortCrash(t *testing.T) {
	eachCluster(t, "crash", func(t *testing.T, e *env) {
		rc := newReceiver(t, codes(http.StatusRequestEntityTooLarge, http.StatusRequestEntityTooLarge, http.StatusOK))
		cp := e.digestPoint(t, rc.URL, 0)
		job, _ := e.digestJobOf(t, cp, "webhook", shortMembers(2))
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET timeout_ms = 1000 WHERE id = $1", job)
		var once sync.Once
		e.start(t, wopts{at: func(p notify.HookPoint, _ *notify.HookInfo) bool {
			if p == notify.HookFinalise {
				once.Do(runtime.Goexit) // its transaction is rolled back and its claim left
			}
			return true
		}})
		waitFor(t, time.Minute, "the short form", func() bool { return rc.count() == 3 })
		waitFor(t, 10*time.Second, "its end", e.done(t, shortOf(job)))
		rs := rc.all()
		if string(rs[0].body) != string(rs[1].body) || !strings.Contains(saidOf(t, rs[2].body).Title, "(short)") {
			t.Error("want the same body twice, then the short form")
		}
		if n := e.jobCount(t); n != 2 {
			t.Errorf("%d jobs, want 2", n)
		}
	})
}

// TestDigestShortGuardFails: while the newer messages can't be read the short form is put off, never sent unchecked.
func TestDigestShortGuardFails(t *testing.T) {
	eachCluster(t, "unreadable", func(t *testing.T, e *env) {
		rc := newReceiver(t, codes(http.StatusRequestEntityTooLarge, http.StatusOK))
		cp := e.digestPoint(t, rc.URL, 0)
		job, _ := e.digestJobOf(t, cp, "webhook", shortMembers(2))
		id := e.news(t, cp, "g1")
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET due_at = now() + interval '1 hour', payload = '{\"digest\": {\"members\": 1}}' WHERE id = $1", id)
		e.start(t, wopts{})
		waitFor(t, 15*time.Second, "the put-off", func() bool { return strings.Contains(string(e.logs.Bytes()), "alerting_digest_short_failed") })
		if n := rc.count(); n != 1 {
			t.Fatalf("%d requests, want the digest's only", n)
		}
		waitFor(t, 5*time.Second, "the end of the run", func() bool { return !e.job(t, shortOf(job)).claimed })
		if wait := e.job(t, shortOf(job)).due - float64(time.Now().Unix()); wait < 20 {
			t.Errorf("looked at again in %.0f s, want about 30", wait) // code review r1 #4
		}
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM delivery_jobs WHERE id = $1", id)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET due_at = now() WHERE id = $1", shortOf(job))
		waitFor(t, 15*time.Second, "the short form", e.done(t, shortOf(job)))
		if n := rc.count(); n != 2 {
			t.Errorf("%d requests, want 2", n)
		}
	})
}

// TestDigestShortLink (code review r1 #5): the public URL passes the organisation's redaction policy (T16-019), and without
// one there is no link.
func TestDigestShortLink(t *testing.T) {
	for _, tc := range []struct{ name, url, want string }{
		{"masked", "https://dash.example.test/CUST-654321", "is a short one. Details: https://dash.example.test/[redacted-customer-ref]/alerting\n"},
		{"none", "", "is a short one.\n"},
	} {
		eachCluster(t, tc.name, func(t *testing.T, e *env) {
			e.savePolicy(t, e.org, 0, tenantPolicy)
			rc := newReceiver(t, codes(http.StatusRequestEntityTooLarge, http.StatusOK))
			e.digestJobOf(t, e.digestPoint(t, rc.URL, 0), "webhook", shortMembers(2))
			e.start(t, wopts{publicURL: tc.url, noPublicURL: tc.url == ""})
			waitFor(t, 15*time.Second, "the short form", func() bool { return rc.count() == 2 })
			if m := saidOf(t, rc.all()[1].body).Message; !strings.Contains(m, tc.want) {
				t.Errorf("text %q, want %q in it", m, tc.want)
			}
		})
	}
}

// TestDigestShortNot: what isn't sent again: another refusal, a digest of one notification, one frozen by an older worker, one with
// owner-of-origin work.
func TestDigestShortNot(t *testing.T) {
	for _, tc := range []struct {
		name       string
		code, n    int
		beforeSend string
	}{
		{"401", 401, 3, ""}, {"403", 403, 3, ""}, {"404", 404, 3, ""}, {"one", 413, 1, ""},
		{"old-worker", 413, 3, "UPDATE delivery_jobs SET payload = payload #- '{digest,sent}' WHERE id = $1"},
		{"owner", 413, 3, "UPDATE delivery_jobs SET gate_due_at = now() WHERE id = $1"},
	} {
		eachCluster(t, tc.name, func(t *testing.T, e *env) {
			rc := newReceiver(t, status(tc.code))
			cp := e.digestPoint(t, rc.URL, 0)
			job, _ := e.digestJobOf(t, cp, "webhook", shortMembers(tc.n))
			if tc.beforeSend != "" {
				first := e.start(t, wopts{at: killAt(notify.HookBeforeCheck, 1, nil)})
				waitFor(t, 10*time.Second, "the freeze", func() bool { return len(e.job(t, job).body) > 0 })
				first.stop()
				storetest.Exec(t, e.tdb.SuperURL, tc.beforeSend, job)
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE delivery_jobs SET claim_expires_at = now() WHERE id = $1", job)
			}
			e.start(t, wopts{})
			waitFor(t, 15*time.Second, "the refusal", e.done(t, job))
			time.Sleep(time.Second)
			if n, s := rc.count(), e.job(t, job).status; n != 1 || s != "failed" || e.jobCount(t) != 1 {
				t.Errorf("%d requests, %d jobs, %s; want one, failed", n, e.jobCount(t), s)
			}
		})
	}
}
