//go:build itest

package notify_test

import (
	"bytes"
	"encoding/base64"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The template library's delivery itests (itest:template-delivery, #628 §4.1, ALR-064,
// ADR-0074): an override calls a library entry; the render reads the contact point and the
// library in one statement, version-checked against the secrets' snapshot, so a body never mixes
// old and new settings, overrides or library.

// putTemplate writes the library entry name of org as a library write would: a new row at
// version 1, or the body at version + 1.
func (e *env) putTemplate(t *testing.T, org core.OrgID, name, body string) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_templates (org_id, name, id, body, version) VALUES ($1, $2, gen_random_uuid(), $3, 1)
		ON CONFLICT (org_id, name) DO UPDATE SET body = EXCLUDED.body, version = notification_templates.version + 1, updated_at = now()`,
		uuid.UUID(org), name, body)
}

// footerV is the entry footer at a mark.
func footerV(mark string) string { return `{{ define "footer" }}— ` + mark + `{{ end }}` }

// onJob calls fn at the job's n-th arrival (from 1) at hook point p, and counts every arrival.
type onJob struct {
	mu    sync.Mutex
	job   uuid.UUID
	seen  map[notify.HookPoint]int
	calls map[notify.HookPoint]func(n int, info *notify.HookInfo)
}

func newOnJob() *onJob {
	return &onJob{seen: map[notify.HookPoint]int{}, calls: map[notify.HookPoint]func(int, *notify.HookInfo){}}
}

func (o *onJob) set(job uuid.UUID) {
	o.mu.Lock()
	o.job = job
	o.mu.Unlock()
}

func (o *onJob) at(p notify.HookPoint, info *notify.HookInfo) bool {
	o.mu.Lock()
	if info == nil || info.Job != o.job {
		o.mu.Unlock()
		return true
	}
	o.seen[p]++
	n, fn := o.seen[p], o.calls[p]
	o.mu.Unlock()
	if fn != nil {
		fn(n, info)
	}
	return true
}

func (o *onJob) count(p notify.HookPoint) int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.seen[p]
}

// TestDeliveryLibrarySnapshot (itest:template-delivery, #628 review r2 #1): a save of the contact
// point and of the library while the render reads gives an all-new body (before the read) or an
// all-old one (after it), never a mix; a second job reuses the cached library.
func TestDeliveryLibrarySnapshot(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			for _, tc := range []struct {
				name              string
				point             notify.HookPoint
				alerts, truncated int
				message           string
			}{
				{"before the read", notify.HookLoadTemplates, 2, 0, "— v2!"},
				{"after the read", notify.HookAfterLoadTemplates, 1, 1, "— v1"},
			} {
				t.Run(tc.name, func(t *testing.T) {
					e := newEnv(t, c)
					rc := newReceiver(t, status(200))
					e.putTemplate(t, e.org, "footer", footerV("v1"))
					old := notifytest.ContactPoint{UID: "snap", Templates: tplJSON("", `{{ template "footer" . }}`), Hook: notifytest.Hook{URL: rc.URL + "/hook", MaxAlerts: 1}}
					cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, old)
					hooks := newOnJob()
					hooks.calls[tc.point] = func(n int, _ *notify.HookInfo) {
						if n != 1 {
							return
						}
						changed := old
						changed.Templates, changed.Hook.MaxAlerts = tplJSON("", `{{ template "footer" . }}!`), 2
						notifytest.UpdateContactPoint(t, e.db, e.sec, e.org, cp, "snap", changed)
						e.putTemplate(t, e.org, "footer", footerV("v2"))
					}
					id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(2), MaxAttempts: 1})
					hooks.set(id)
					eng := templates.New()
					e.start(t, wopts{at: hooks.at, templates: eng})
					waitFor(t, 60*time.Second, "the job to finish", e.done(t, id))
					b := decodeBody(t, sentIsStored(t, e, id, rc))
					if len(b.Alerts) != tc.alerts || b.TruncatedAlerts != tc.truncated || b.Message != tc.message {
						t.Errorf("%d alerts, truncatedAlerts %d, message %q; want %d, %d, %q", len(b.Alerts), b.TruncatedAlerts, b.Message,
							tc.alerts, tc.truncated, tc.message)
					}
					if tc.point != notify.HookLoadTemplates {
						return
					}
					// (c) A second job: the library at the same versions is not compiled again.
					n := eng.Compiles()
					id2, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(2), MaxAttempts: 1})
					waitFor(t, 60*time.Second, "the second job to finish", e.done(t, id2))
					if got := decodeBody(t, e.job(t, id2).body).Message; got != "— v2!" || eng.Compiles() != n {
						t.Errorf("second job: message %q, %d compiles; want — v2! and none", got, eng.Compiles()-n)
					}
				})
			}
		})
	}
}

// basicPassword is the password of a request's basic credentials.
func basicPassword(r req) string {
	raw, _ := base64.StdEncoding.DecodeString(strings.TrimPrefix(r.header.Get("Authorization"), "Basic "))
	_, pw, _ := strings.Cut(string(raw), ":")
	return pw
}

// TestDeliveryRenderSettingsCoherent (itest:template-delivery, #628 review r3 #1): a save between
// the secrets' snapshot and the render makes the run take the snapshot again; the send then
// carries the new destination, credentials and text together. A second save before the re-run
// releases the claim with no attempt, and the job is delivered coherently later.
func TestDeliveryRenderSettingsCoherent(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			for _, twice := range []bool{false, true} {
				name := map[bool]string{false: "one save", true: "two saves"}[twice]
				t.Run(name, func(t *testing.T) {
					e := newEnv(t, c)
					a, b := newReceiver(t, status(200)), newReceiver(t, status(200))
					e.putTemplate(t, e.org, "footer", footerV("v1"))
					old := notifytest.ContactPoint{UID: "coh", Templates: tplJSON("", `{{ template "footer" . }}`),
						Hook: notifytest.Hook{URL: a.URL + "/hook", BasicUser: "u", BasicPassword: "pw1"}}
					cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, old)
					changed := old
					changed.Templates = tplJSON("", `{{ template "footer" . }}!`)
					changed.Hook.URL, changed.Hook.BasicPassword = b.URL+"/hook", "pw2"
					final := changed
					final.Templates = tplJSON("", `{{ template "footer" . }}!!`)
					hooks := newOnJob()
					var released struct {
						sync.Mutex
						seen          bool
						sent, attempt int
						bodyNull      bool
					}
					hooks.calls[notify.HookLoadTemplates] = func(n int, info *notify.HookInfo) {
						switch {
						case n == 1:
							notifytest.UpdateContactPoint(t, e.db, e.sec, e.org, cp, "coh", changed)
							e.putTemplate(t, e.org, "footer", footerV("v2"))
						case n == 2 && twice:
							notifytest.UpdateContactPoint(t, e.db, e.sec, e.org, cp, "coh", final)
						case n == 3 && twice:
							released.Lock()
							released.seen, released.sent, released.attempt = true, a.count()+b.count(), int(info.Attempt)
							released.bodyNull = storetest.QueryString(t, e.tdb.SuperURL, "SELECT (body IS NULL)::text FROM delivery_jobs WHERE id = $1", info.Job) == "true"
							released.Unlock()
						}
					}
					id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 1})
					hooks.set(id)
					e.start(t, wopts{at: hooks.at})
					waitFor(t, 60*time.Second, "the job to finish", e.done(t, id))
					want := "— v2!"
					if twice {
						want = "— v2!!"
						released.Lock()
						if !released.seen || released.sent != 0 || released.attempt != 0 || !released.bodyNull {
							t.Errorf("after the second save: claimed again %v, %d sent, attempt %d, body NULL %v; want a released claim with nothing sent",
								released.seen, released.sent, released.attempt, released.bodyNull)
						}
						released.Unlock()
					}
					if a.count() != 0 || b.count() != 1 {
						t.Fatalf("%d requests to A, %d to B; want one to B", a.count(), b.count())
					}
					got := b.all()[0]
					if msg := decodeBody(t, got.body).Message; basicPassword(got) != "pw2" || msg != want || !bytes.Equal(got.body, e.job(t, id).body) {
						t.Errorf("sent password %q message %q; want pw2 and %q, the stored body", basicPassword(got), msg, want)
					}
					if n := hooks.count(notify.HookLoadSecrets); n < 2 {
						t.Errorf("the secrets' snapshot ran %d times, want again after the save", n)
					}
					if j := e.job(t, id); j.attempt != 1 {
						t.Errorf("attempt %d, want 1", j.attempt)
					}
				})
			}
		})
	}
}

// TestDeliveryWithLibrary (itest:template-delivery, ALR-064, ADR-0074): an override's library
// call renders into the stored body; a retry sends the stored bytes after the entry changed; the
// next notification carries the new entry.
func TestDeliveryWithLibrary(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, codes(500, 200, 200))
			e.putTemplate(t, e.org, "footer", `{{ define "footer" }}— {{ .CommonLabels.team }}{{ end }}`)
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 2, Templates: tplJSON("", `{{ template "footer" . }}`),
				Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			n := notifytest.Fixture(1)
			n.CommonLabels["team"] = "payments"
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
			var once sync.Once
			e.start(t, wopts{finalised: func(*notify.HookInfo, int64) {
				once.Do(func() { e.putTemplate(t, e.org, "footer", `{{ define "footer" }}— new{{ end }}`) })
			}})
			waitFor(t, 60*time.Second, "the job to finish", e.done(t, id))
			stored := e.job(t, id).body
			all := rc.all()
			if len(all) != 2 || !bytes.Equal(all[0].body, stored) || !bytes.Equal(all[1].body, stored) || decodeBody(t, stored).Message != "— payments" {
				t.Fatalf("%d sends; want two of the stored body with — payments (%q)", len(all), decodeBody(t, stored).Message)
			}
			id2, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: n})
			waitFor(t, 60*time.Second, "the second job to finish", e.done(t, id2))
			if got := decodeBody(t, e.job(t, id2).body).Message; got != "— new" {
				t.Errorf("second notification %q, want — new", got)
			}
		})
	}
}

// TestDeliveryLibraryMissing (T16-020, T11-003): a call to an entry that is gone, or that only
// another organisation has, falls back to the default, flagged exec on the job and its rows.
func TestDeliveryLibraryMissing(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, c)
			rc := newReceiver(t, status(200))
			e.putTemplate(t, e.org, "footer", `{{ define "footer" }}ORG-A-FOOTER{{ end }}`)
			tpl := tplJSON("", `{{ template "footer" . }}`)
			cp := notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 0, Templates: tpl, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM notification_templates WHERE name = 'footer'")
			e.putTemplate(t, e.org, "other", "kept") // a library without the entry
			e.start(t, wopts{})
			id, _ := notifytest.Enqueue(t, e.db, e.org, cp, notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 1})
			waitFor(t, 60*time.Second, "the job to finish", e.done(t, id))
			b := decodeBody(t, sentIsStored(t, e, id, rc))
			if !strings.HasPrefix(b.Message, "● Firing HighLatency") {
				t.Errorf("(a) message %q, want the default", b.Message)
			}
			if j, rows := e.fallbacks(t, id); j != "exec" || len(rows) != 1 || rows[0] != "exec" {
				t.Errorf("(a) fallback job %s rows %v, want exec", j, rows)
			}
			// (b) Organisation A has footer again; B's override calls it.
			e.putTemplate(t, e.org, "footer", `{{ define "footer" }}ORG-A-FOOTER{{ end }}`)
			other := e.newOrg(t)
			cpB := notifytest.SeedContactPoint(t, e.db, e.sec, other, notifytest.ContactPoint{Retries: 0, Templates: tpl, Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			idB, _ := notifytest.Enqueue(t, e.db, other, cpB, notifytest.Job{Notification: notifytest.Fixture(1), MaxAttempts: 1})
			waitFor(t, 60*time.Second, "B's job to finish", e.done(t, idB))
			body := e.job(t, idB).body
			if bytes.Contains(body, []byte("ORG-A-FOOTER")) || !strings.HasPrefix(decodeBody(t, body).Message, "● Firing HighLatency") {
				t.Errorf("(b) B's body %s, want the default and no text of A", body)
			}
			if j, _ := e.fallbacks(t, idB); j != "exec" {
				t.Errorf("(b) fallback %s, want exec", j)
			}
		})
	}
}
