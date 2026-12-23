//go:build itest

package notify_test

import (
	"bytes"
	"encoding/hex"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

const ticketHeld = "waiting to see whether the ticket exists"

// jiraCase is one contact point of a site, and the messages of one alert group to it.
type jiraCase struct {
	*env
	site *notifytest.JiraSite
	cp   uuid.UUID
}

func newJiraCase(t *testing.T, c storetest.Cluster, o notifytest.SiteOptions) *jiraCase {
	t.Helper()
	e := newEnv(t, c)
	s := notifytest.JiraSites().NewSite(t, o)
	return &jiraCase{env: e, site: s, cp: notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Retries: 5,
		Hook: notifytest.Hook{Kind: "jira", Token: s.Token, Jira: s.Settings(nil)}})}
}

// send enqueues the group's next message.
func (j *jiraCase) send(t *testing.T, reason string, mod ...func(*notifytest.Job)) uuid.UUID {
	t.Helper()
	n := notifytest.Fixture(2)
	n.Reason = reason
	if reason == "all_resolved" {
		n.Status = "resolved"
		for i := range n.Alerts {
			n.Alerts[i].Status = "resolved"
		}
	}
	job := notifytest.Job{Notification: n, IntegrationKind: "jira", OrderKey: notify.OrderKey(j.cp, "hook", "group"), TimeoutMs: 5000}
	for _, m := range mod {
		m(&job)
	}
	id, _ := notifytest.Enqueue(t, j.db, j.org, j.cp, job)
	return id
}

// delivered waits for a job's delivery.
func (j *jiraCase) delivered(t *testing.T, what string, id uuid.UUID) {
	t.Helper()
	waitFor(t, 30*time.Second, what, j.done(t, id))
	if s := j.job(t, id); s.status != "delivered" {
		t.Errorf("%s: %s (%s), want delivered", what, s.status, s.lastErr)
	}
}

// row is the ticket's row as text: its id, whether it is stamped, and whether it is closed.
func (j *jiraCase) row(t *testing.T) string {
	t.Helper()
	return storetest.QueryString(t, j.tdb.SuperURL, `SELECT coalesce((SELECT concat_ws(' ', coalesce(external_id, 'none'), CASE WHEN create_at IS NULL THEN 'settled' ELSE 'stamped' END,
		CASE WHEN closed_at IS NULL THEN 'open' ELSE 'closed' END) FROM notify_tickets), 'no row')`)
}

func (j *jiraCase) stampedAt(t *testing.T) string {
	t.Helper()
	return storetest.QueryString(t, j.tdb.SuperURL, "SELECT coalesce((SELECT create_at::text FROM notify_tickets), 'none')")
}

// one checks that the site holds exactly one issue, done or not, with n comments, and that its description
// or a comment never went to another.
func (j *jiraCase) one(t *testing.T, done bool, comments int) {
	t.Helper()
	is := j.site.Issues()
	if len(is) != 1 || is[0].Done() != done || len(is[0].Comments) != comments {
		t.Errorf("issues %+v, want one, done %v, with %d comments\n%s", is, done, comments, j.site.Calls())
	}
}

func (j *jiraCase) held(t *testing.T, id uuid.UUID) func() bool {
	return func() bool { return j.job(t, id).lastErr == ticketHeld }
}

// drop is a script that closes the connection after the first create's work.
func dropCreate(method, path string, i int) notifytest.JiraAnswer {
	return notifytest.JiraAnswer{Drop: method == http.MethodPost && path == "/issue" && i == 0}
}

// loseClaim ends the claim of a job whose worker died.
func (j *jiraCase) loseClaim(t *testing.T, id uuid.UUID) {
	t.Helper()
	j.set(t, id, "claim_expires_at = now() - interval '1 second'")
}

// TestJiraDelivery (itest:jira-delivery, ALR-055, ALR-068, T16-014, #757 §4.1) against a local stand-in for
// Jira: one alert group has one ticket, whatever is lost: an answer, a worker, the database's, the token or the
// search. Nothing is sent for it until the lost create had time to show, and none is made before a search
// succeeded. The token is in no row and no log.
func TestJiraDelivery(t *testing.T) {
	t.Parallel()
	const settle = 2 * time.Second
	for _, c := range storetest.Clusters(t) {
		run := func(name string, o notifytest.SiteOptions, fn func(t *testing.T, j *jiraCase)) {
			t.Run(c.Name+"/"+name, func(t *testing.T) {
				t.Parallel()
				j := newJiraCase(t, c, o)
				token := j.site.Token
				fn(t, j)
				hay := j.dump(t)
				hay = append(hay, []byte(storetest.QueryString(t, j.tdb.SuperURL, "SELECT coalesce(string_agg(n::text, '|'), '') FROM notify_tickets n")))
				secretstest.AssertAbsent(t, []byte(token), hay...)
			})
		}
		for _, dc := range []bool{false, true} {
			run(fmt.Sprintf("a: a life, data center %v", dc), notifytest.SiteOptions{DataCenter: dc}, func(t *testing.T, j *jiraCase) {
				j.start(t, wopts{ticketSettle: settle})
				j.delivered(t, "the first", j.send(t, "first"))
				if got := j.row(t); got != "10001 settled open" {
					t.Errorf("row %s, want the id", got)
				}
				j.delivered(t, "the repeat", j.send(t, "repeat"))
				j.one(t, false, 0)
				j.delivered(t, "the new alert", j.send(t, "new_alerts"))
				j.one(t, false, 1)
				j.delivered(t, "the end", j.send(t, "all_resolved"))
				j.one(t, true, 2)
				if got := j.row(t); got != "10001 settled closed" {
					t.Errorf("row %s, want it closed", got)
				}
				if n := j.site.Count(http.MethodPost, "/search/jql") + j.site.Count(http.MethodPost, "/search"); n != 0 {
					t.Errorf("%d searches, want none: nothing was lost", n)
				}
			})
		}
		run("b: the answer is lost", notifytest.SiteOptions{Lag: time.Second, Answer: dropCreate}, func(t *testing.T, j *jiraCase) {
			j.start(t, wopts{ticketSettle: settle})
			id := j.send(t, "first")
			waitFor(t, 30*time.Second, "the hold", j.held(t, id))
			if s := j.job(t, id); s.status != "pending" || s.attempt != 1 || j.row(t) != "none stamped open" {
				t.Errorf("held: %+v, row %s; want one attempt and the stamp", s, j.row(t))
			}
			// The hold counts from the stamp, which is written before the request leaves.
			stamp, err := strconv.ParseFloat(storetest.QueryString(t, j.tdb.SuperURL, "SELECT extract(epoch FROM create_at)::text FROM notify_tickets"), 64)
			if err != nil {
				t.Fatal(err)
			}
			if got := j.site.Calls(); got != "POST /issue" {
				t.Errorf("requests while held:\n%s", got)
			}
			j.delivered(t, "the first message", id)
			j.one(t, false, 1)
			rs := j.site.Requests()
			if gap := rs[1].At.Sub(time.UnixMicro(int64(stamp * 1e6))); gap < settle-time.Millisecond || rs[1].Path != "/search/jql" || j.row(t) != "10001 settled open" {
				t.Errorf("then %s after %v, row %s; want the search %v after the stamp", rs[1].Path, gap, j.row(t), settle)
			}
			if s := j.job(t, id); s.attempt != 2 {
				t.Errorf("%d attempts, want 2: a hold is none", s.attempt)
			}
		})
		for name, p := range map[string]notify.HookPoint{"c: dies before the request": notify.HookAfterMark, "c: dies after the request": notify.HookAfterSend} {
			run(name, notifytest.SiteOptions{Lag: time.Second}, func(t *testing.T, j *jiraCase) {
				died := make(chan struct{})
				w := j.start(t, wopts{ticketSettle: settle, at: killAt(p, 1, func() { close(died) })})
				id := j.send(t, "first")
				<-died
				w.kill()
				j.loseClaim(t, id)
				j.start(t, wopts{ticketSettle: settle})
				j.delivered(t, "the first message, by another worker", id)
				is := j.site.Issues()
				if len(is) != 1 || j.row(t) != "10001 settled open" || j.site.Count(http.MethodPost, "/issue") != 1 {
					t.Errorf("issues %+v, row %s, want one\n%s", is, j.row(t), j.site.Calls())
				}
			})
		}
		run("d: the outcome is not stored", notifytest.SiteOptions{Lag: time.Second}, func(t *testing.T, j *jiraCase) {
			storetest.Exec(t, j.tdb.SuperURL, `CREATE FUNCTION public.no_finish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'lost'; END $$`)
			storetest.Exec(t, j.tdb.SuperURL, `CREATE TRIGGER no_finish BEFORE UPDATE ON public.notify_tickets FOR EACH ROW EXECUTE FUNCTION public.no_finish()`)
			w := j.start(t, wopts{ticketSettle: settle})
			id := j.send(t, "first")
			waitFor(t, 30*time.Second, "the failed finalise", func() bool { return bytes.Contains(j.logs.Bytes(), []byte("alerting_delivery_finalise_failed")) })
			w.kill()
			storetest.Exec(t, j.tdb.SuperURL, "DROP TRIGGER no_finish ON public.notify_tickets")
			j.loseClaim(t, id)
			j.start(t, wopts{ticketSettle: settle})
			j.delivered(t, "the first message, by another worker", id)
			j.one(t, false, 1)
			if n := j.site.Count(http.MethodPost, "/issue"); n != 1 {
				t.Errorf("%d creates, want 1", n)
			}
		})
		run("e: the end comes meanwhile", notifytest.SiteOptions{Lag: time.Second, Answer: dropCreate}, func(t *testing.T, j *jiraCase) {
			j.start(t, wopts{ticketSettle: settle})
			first := j.send(t, "first")
			waitFor(t, 30*time.Second, "the hold", j.held(t, first))
			end := j.send(t, "all_resolved")
			waitFor(t, 30*time.Second, "the end's hold", j.held(t, end))
			j.delivered(t, "the end", end)
			waitFor(t, 30*time.Second, "the first message", j.done(t, first))
			j.one(t, true, 1)
			if s := j.job(t, first); s.status != "expired" || s.lastErr != orderSuperseded {
				t.Errorf("the first message: %s (%s), want it superseded", s.status, s.lastErr)
			}
		})
		// A refused create made no ticket: a settle of an hour would show as a timeout.
		run("f: limited", notifytest.SiteOptions{Answer: func(m, p string, i int) notifytest.JiraAnswer {
			if p == "/issue" && i == 0 {
				return notifytest.JiraAnswer{Status: http.StatusTooManyRequests, RetryAfter: "1"}
			}
			return notifytest.JiraAnswer{}
		}}, func(t *testing.T, j *jiraCase) {
			j.start(t, wopts{ticketSettle: time.Hour})
			id := j.send(t, "first")
			j.delivered(t, "the first message", id)
			j.one(t, false, 0)
			if rows := j.rows(t, id); len(rows) != 2 || rows[0].status != "rate_limited" || rows[0].code != "429" || rows[1].code != "201" {
				t.Errorf("rows %+v, want rate_limited 429, then 201", rows)
			}
		})
		run("f: a field is missing", notifytest.SiteOptions{Required: []string{"customfield_10042"}}, func(t *testing.T, j *jiraCase) {
			j.start(t, wopts{ticketSettle: time.Hour})
			id := j.send(t, "first")
			waitFor(t, 30*time.Second, "the refusal", j.done(t, id))
			rows := j.rows(t, id)
			if s := j.job(t, id); s.status != "failed" || len(rows) != 1 || rows[0].code != "400" || rows[0].reason != "ticket_field:customfield_10042" || j.row(t) != "none settled open" {
				t.Errorf("job %+v, rows %+v, ticket %s; want one failed 400 that names the field", s, rows, j.row(t))
			}
			extra := j.site.Settings(nil)
			extra["extraFields"] = []map[string]string{{"key": "customfield_10042", "value": `{"value":"Platform"}`}}
			notifytest.UpdateContactPoint(t, j.db, j.sec, j.org, j.cp, storetest.QueryString(t, j.tdb.SuperURL, "SELECT uid FROM contact_points WHERE id = $1", j.cp), notifytest.ContactPoint{Retries: 5, Hook: notifytest.Hook{Kind: "jira", Token: j.site.Token, Jira: extra}})
			j.delivered(t, "the next message", j.send(t, "repeat"))
			j.one(t, false, 0)
			if got := string(j.site.Issues()[0].Fields["customfield_10042"]); got != `{"value":"Platform"}` {
				t.Errorf("the field is %s", got)
			}
		})
		run("g: the token dies before the end", notifytest.SiteOptions{}, func(t *testing.T, j *jiraCase) {
			j.start(t, wopts{ticketSettle: settle})
			j.delivered(t, "the first message", j.send(t, "first"))
			j.site.Kill()
			id := j.send(t, "all_resolved")
			waitFor(t, 30*time.Second, "the end", j.done(t, id))
			if rows := j.rows(t, id); j.job(t, id).status != "failed" || len(rows) != 1 || rows[0].code != "401" || j.row(t) != "10001 settled open" {
				t.Errorf("job %+v, rows %+v, ticket %s; want one failed 401 and an open ticket", j.job(t, id), rows, j.row(t))
			}
			j.one(t, false, 0)
		})
		run("h: the token dies after a lost create", notifytest.SiteOptions{Answer: dropCreate}, func(t *testing.T, j *jiraCase) {
			j.start(t, wopts{ticketSettle: settle})
			id := j.send(t, "first")
			waitFor(t, 30*time.Second, "the hold", j.held(t, id))
			at := j.stampedAt(t)
			j.site.Kill()
			waitFor(t, 30*time.Second, "the refusal", j.done(t, id))
			if rows := j.rows(t, id); j.job(t, id).status != "failed" || rows[len(rows)-1].code != "401" || j.stampedAt(t) != at || at == "none" {
				t.Errorf("job %+v, rows %+v, stamp %s, want failed 401 and the stamp of %s", j.job(t, id), rows, j.stampedAt(t), at)
			}
			notifytest.ReplaceSecret(t, j.db, j.sec, j.org, j.cp, "hook.token", j.site.Renew())
			next := j.send(t, "repeat")
			j.delivered(t, "the next message", next)
			j.one(t, false, 0)
			if n := j.site.Count(http.MethodPost, "/issue"); n != 1 || j.row(t) != "10001 settled open" {
				t.Errorf("%d creates, row %s; want 1, and the ticket found", n, j.row(t))
			}
		})
		run("i: the search fails after a lost create", notifytest.SiteOptions{Answer: func(m, p string, i int) notifytest.JiraAnswer {
			if p == "/search/jql" && i < 2 {
				return notifytest.JiraAnswer{Status: http.StatusServiceUnavailable}
			}
			return dropCreate(m, p, i)
		}}, func(t *testing.T, j *jiraCase) {
			holds := func() int { return strings.Count(string(j.logs.Bytes()), ticketHeld) }
			j.start(t, wopts{ticketSettle: settle})
			id := j.send(t, "first")
			waitFor(t, 30*time.Second, "the first search", func() bool { return j.site.Count(http.MethodPost, "/search/jql") > 0 })
			before := holds()
			j.delivered(t, "the first message", id)
			j.one(t, false, 1)
			if n, h := j.site.Count(http.MethodPost, "/issue"), holds(); n != 1 || h != before || before == 0 {
				t.Errorf("%d creates, %d holds and %d after the first search; want 1, and none after", n, before, h)
			}
		})
		// The history cannot be read (code review r1 #3): what is new is not known, so the message is news and
		// no alert is missed, and it says so to nobody.
		run("k: the history is not read", notifytest.SiteOptions{}, func(t *testing.T, j *jiraCase) {
			w := j.start(t, wopts{ticketSettle: settle})
			j.delivered(t, "the first", j.send(t, "first"))
			release := storetest.InTx(t, j.tdb.SuperURL, "LOCK TABLE alert_notifications IN ACCESS EXCLUSIVE MODE")
			id := j.send(t, "some_resolved", func(x *notifytest.Job) {
				for i := range x.Notification.Alerts {
					a := &x.Notification.Alerts[i]
					a.Key = hex.EncodeToString(a.RuleID[:]) + a.Fingerprint
				}
			})
			waitFor(t, 20*time.Second, "the failed lookup", func() bool { return metric(t, w.reg, "dash_alerting_new_lookup_failed_total", nil) >= 1 })
			release()
			j.delivered(t, "the message", id)
			j.one(t, false, 1)
			if c := j.site.Issues()[0].Comments[0]; !strings.HasPrefix(c, "2 firing now in this group.") {
				t.Errorf("comment %q", c)
			}
		})
		// Two messages without a lane, as the watchdog's are, marked at the same moment.
		run("j: two at once without a lane", notifytest.SiteOptions{}, func(t *testing.T, j *jiraCase) {
			bare := func(x *notifytest.Job) { x.OrderKey = nil }
			ids := []uuid.UUID{j.send(t, "first", bare), j.send(t, "repeat", bare), j.send(t, "repeat", bare)}
			j.start(t, wopts{ticketSettle: settle})
			for _, id := range ids {
				j.delivered(t, "a message", id)
			}
			if n := len(j.site.Issues()); n != 1 {
				t.Errorf("%d issues, want 1\n%s", n, j.site.Calls())
			}
		})
	}
}
