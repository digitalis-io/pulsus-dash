//go:build itest

package dispatch

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// jiraInteg is a jira integration uid of the site s.
func jiraInteg(uid string, s *notifytest.JiraSite) map[string]any {
	return map[string]any{"uid": uid, "kind": "jira", "settings": s.Settings(map[string]string{"value": s.Token})}
}

// jiraDefault seeds the default contact point with one jira integration of s.
func (e *henv) jiraDefault(t *testing.T, s *notifytest.JiraSite) uuid.UUID {
	t.Helper()
	return notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Name: "jira", UID: "jira", Retries: 3, Default: true,
		TimeoutSeconds: 10, Hook: notifytest.Hook{Kind: "jira", Token: s.Token, Jira: s.Settings(nil)}})
}

// waitIssues waits until s holds n issues that cond takes.
func waitIssues(t *testing.T, s *notifytest.JiraSite, what string, cond func(is []notifytest.JiraIssue) bool) {
	t.Helper()
	waitCond(t, what+" ("+strings.ReplaceAll(s.Calls(), "\n", ", ")+")", func() bool { return cond(s.Issues()) })
}

func issuesAre(n, done int) func([]notifytest.JiraIssue) bool {
	return func(is []notifytest.JiraIssue) bool {
		d := 0
		for _, i := range is {
			if i.Done() {
				d++
			}
		}
		return len(is) == n && d == done
	}
}

// jiraJobs are the statuses of the organisation's jobs, by creation.
func (e *henv) jiraJobs() string {
	return e.q(`SELECT coalesce(string_agg(payload->>'reason' || ':' || status, ' ' ORDER BY created_at, id), '') FROM delivery_jobs WHERE org_id = $1`, uuid.UUID(e.org))
}

// TestJiraLifecycle (itest:jira-lifecycle, ALR-055, T16-015, #757 §4.2): a ticket's life through the
// dispatcher and the worker, and what people do to it meanwhile.
func TestJiraLifecycle(t *testing.T) {
	short := Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: 2 * time.Second}
	for _, c := range storetest.Clusters(t) {
		start := func(t *testing.T, tm Timing) (*henv, *notifytest.JiraSite, *Dispatcher, *twriter, uuid.UUID, time.Time) {
			t.Helper()
			e := newEnv(t, c)
			site := notifytest.JiraSites().NewSite(t, notifytest.SiteOptions{})
			e.jiraDefault(t, site)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tm)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			waitIssues(t, site, "the ticket", issuesAre(1, 0))
			e.settle(t)
			return e, site, d, w, r, t0
		}
		t.Run(c.Name+"/fires again", func(t *testing.T) {
			e, site, d, w, r, t0 := start(t, tt)
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			waitIssues(t, site, "the end", issuesAre(1, 1))
			e.settle(t)
			t1 := t0.Add(time.Minute)
			e.emit(t, e.org, r, 1, "firing", t1, time.Time{})
			e.passTimes(t, d, w, t1, 0, ms2(200), ms2(1200))
			waitIssues(t, site, "a second ticket", issuesAre(2, 1))
			e.settle(t)
			if is := site.Issues(); len(is) != 2 || is[0].Labels[0] == is[1].Labels[0] || len(is[1].Comments) != 0 {
				t.Errorf("issues %+v, want a second with its own mark", is)
			}
		})
		t.Run(c.Name+"/closed by hand", func(t *testing.T) {
			e, site, d, w, r, t0 := start(t, short)
			site.Edit(0, func(i *notifytest.JiraIssue) { i.Status = "Done" })
			e.passTimes(t, d, w, t0, ms2(1200), ms2(2200), ms2(3200))
			waitCond(t, "the repeat", func() bool { return site.Count(http.MethodGet, "/issue/{id}") > 0 })
			e.settle(t)
			if is := site.Issues(); len(is) != 1 || len(is[0].Comments) != 0 {
				t.Errorf("after a repeat: %+v, want the closed ticket left alone", is)
			}
			e.emit(t, e.org, r, 2, "firing", t0.Add(ms2(3300)), time.Time{})
			e.passTimes(t, d, w, t0, ms2(3300), ms2(4400), ms2(5400))
			waitIssues(t, site, "a ticket for the alert that joined", issuesAre(2, 1))
			e.settle(t)
			if is := site.Issues(); is[0].Labels[0] != is[1].Labels[0] {
				t.Errorf("issues %+v, want both under the group's mark", is)
			}
		})
		// A change between firing and NoData is no new alert (code review r1 #2): an open ticket gets no
		// comment, and one that a person closed no successor.
		for _, closed := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/no data, closed by hand %v", c.Name, closed), func(t *testing.T) {
				e, site, d, w, r, t0 := start(t, tt)
				if closed {
					site.Edit(0, func(i *notifytest.JiraIssue) { i.Status = "Done" })
				}
				e.emit(t, e.org, r, 1, "nodata", t0.Add(5*time.Second), time.Time{})
				e.passTimes(t, d, w, t0.Add(5*time.Second), 0, ms2(1200), ms2(2400))
				waitCond(t, "the message about the state", func() bool { return strings.Contains(e.jiraJobs(), "new_alerts:delivered") })
				e.settle(t)
				if is := site.Issues(); len(is) != 1 || len(is[0].Comments) != 0 {
					t.Errorf("issues %+v, want the one ticket without a comment\n%s", is, site.Calls())
				}
				e.emit(t, e.org, r, 2, "firing", t0.Add(8*time.Second), time.Time{})
				e.passTimes(t, d, w, t0.Add(8*time.Second), 0, ms2(1200), ms2(2400))
				if closed {
					waitIssues(t, site, "a ticket for the alert that joined", issuesAre(2, 1))
				} else {
					waitIssues(t, site, "the comment", func(is []notifytest.JiraIssue) bool { return len(is) == 1 && len(is[0].Comments) == 1 })
				}
			})
		}
		t.Run(c.Name+"/deleted", func(t *testing.T) {
			e, site, d, w, r, t0 := start(t, tt)
			site.Edit(0, func(i *notifytest.JiraIssue) { i.Deleted = true })
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			e.settle(t)
			if got := e.jiraJobs(); got != "first:delivered all_resolved:delivered" || site.Count(http.MethodPost, "/issue") != 1 {
				t.Errorf("jobs %s\n%s", got, site.Calls())
			}
		})
		t.Run(c.Name+"/moved", func(t *testing.T) {
			e, site, d, w, r, t0 := start(t, tt)
			site.Edit(0, func(i *notifytest.JiraIssue) { i.Key = "WEB-7" })
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			waitIssues(t, site, "the end by the ticket's id", issuesAre(1, 1))
		})
		t.Run(c.Name+"/ends before any create", func(t *testing.T) {
			e := newEnv(t, c, func(o *envOptions) { o.noWorker = true })
			site := notifytest.JiraSites().NewSite(t, notifytest.SiteOptions{})
			e.jiraDefault(t, site)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			e.startWorker(t, nil)
			e.settle(t)
			if got := e.jiraJobs(); got != "first:expired all_resolved:delivered" || site.Calls() != "" {
				t.Errorf("jobs %s, requests %q; want the first superseded, the end delivered and no request", got, site.Calls())
			}
		})
		t.Run(c.Name+"/re-routed", func(t *testing.T) {
			e := newEnv(t, c)
			a, b := notifytest.JiraSites().NewSite(t, notifytest.SiteOptions{}), notifytest.JiraSites().NewSite(t, notifytest.SiteOptions{DataCenter: true})
			svc := e.pdContacts()
			e.pdCreate(t, svc, "jira-a", false, nil, jiraInteg("j", a))
			e.pdCreate(t, svc, "jira-b", false, nil, jiraInteg("j", b))
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"jira-a","groupWait":"1s","groupInterval":"1s"}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			waitIssues(t, a, "A's ticket", issuesAre(1, 0))
			e.clock.Set(t0.Add(time.Minute))
			e.route(t, d, w, e.org, `{"receiver":"jira-b","groupWait":"1s","groupInterval":"1s"}`)
			e.passTimes(t, d, w, t0, time.Minute+10*time.Second, time.Minute+20*time.Second)
			waitIssues(t, a, "A's end", issuesAre(1, 1))
			waitIssues(t, b, "B's ticket", issuesAre(1, 0))
			e.settle(t)
			if is := a.Issues(); len(is[0].Comments) != 1 || !strings.HasPrefix(is[0].Comments[0], "This group no longer reports here") {
				t.Errorf("A's comments %q, want that the group went elsewhere", is[0].Comments)
			}
		})
		// TestNewAfterRegroup's move, with tickets (code review r2 #12): A and B join C's group. The integration
		// was told of them, that group's ticket was not.
		for _, closed := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/regrouped, closed by hand %v", c.Name, closed), func(t *testing.T) {
				const timings = `"groupWait":"5s","groupInterval":"1m","repeatInterval":"2m"`
				e := newEnv(t, c)
				site := notifytest.JiraSites().NewSite(t, notifytest.SiteOptions{})
				e.jiraDefault(t, site)
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				t0 := e.clock.Now()
				f := t0.Add(5 * time.Second)
				e.route(t, d, w, e.org, `{"groupBy":["team"],`+timings+`,"routes":[{"name":"y","matchers":[{"name":"team","op":"=","value":"y"}],"groupBy":["dc"],"receiver":"jira"}]}`)
				a, b, z := e.ruleT(t, e.org, "a", "Disk full"), e.ruleT(t, e.org, "b", "API errors"), e.ruleT(t, e.org, "c", "Pod restarts")
				x, y := map[string]string{"team": "x", "dc": "1"}, map[string]string{"team": "y", "dc": "1"}
				e.emitL(t, e.org, z, 1, "firing", t0, y)
				e.emitL(t, e.org, a, 1, "firing", t0.Add(time.Second), x)
				e.emitL(t, e.org, b, 1, "firing", t0.Add(2*time.Second), x)
				e.passTimes(t, d, w, t0, 2*time.Second)
				e.passTimes(t, d, w, f, 2*time.Second)
				waitIssues(t, site, "two tickets", issuesAre(2, 0))
				e.settle(t)
				of := func(name string) int {
					return slices.IndexFunc(site.Issues(), func(i notifytest.JiraIssue) bool { return strings.HasPrefix(i.Summary(), name) })
				}
				if closed {
					site.Edit(of("Pod restarts"), func(i *notifytest.JiraIssue) { i.Status = "Done" })
				}
				e.clock.Set(f.Add(10 * time.Second))
				e.route(t, d, w, e.org, `{"groupBy":["dc"],"receiver":"jira",`+timings+`,"routes":[]}`)
				e.settle(t)
				e.passTimes(t, d, w, f, time.Minute)
				e.settle(t)
				is := site.Issues()
				own := is[of("Pod restarts")]
				if !closed && (len(is) != 2 || len(own.Comments) != 1 || !strings.Contains(own.Comments[0], "New · ● Firing Disk full")) {
					t.Errorf("issues %+v, want a comment in C's ticket that names A as new", is)
				}
				if closed && (len(is) != 3 || is[2].Done() || is[2].Labels[0] != own.Labels[0]) {
					t.Errorf("issues %+v, want a new ticket of C's group", is)
				}
				// The next repeat tells nothing new, and the ticket that A and B left is closed by then.
				count := func() (tickets, comments int) {
					for _, i := range site.Issues() {
						if i.Labels[0] == own.Labels[0] {
							tickets, comments = tickets+1, comments+len(i.Comments)
						}
					}
					return tickets, comments
				}
				tickets, comments := count()
				e.passTimes(t, d, w, f, 3*time.Minute+time.Second)
				e.settle(t)
				if n, m := count(); n != tickets || m != comments || !site.Issues()[of("Disk full")].Done() {
					t.Errorf("after a repeat: %+v", site.Issues())
				}
			})
		}
		// Two routes with their own grouping send to one integration: an alert that joins both groups is a
		// comment in both tickets.
		t.Run(c.Name+"/two routes", func(t *testing.T) {
			e := newEnv(t, c)
			site := notifytest.JiraSites().NewSite(t, notifytest.SiteOptions{})
			e.jiraDefault(t, site)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			const timings = `"groupWait":"1s","groupInterval":"1m","repeatInterval":"1h"`
			e.route(t, d, w, e.org, `{"receiver":"jira",`+timings+`,"routes":[{"name":"by-team","matchers":[{"name":"dc","op":"=","value":"1"}],"groupBy":["team"],"receiver":"jira","continue":true},`+
				`{"name":"by-dc","matchers":[{"name":"dc","op":"=","value":"1"}],"groupBy":["dc"],"groupInterval":"2m","receiver":"jira"}]}`)
			a, b := e.ruleT(t, e.org, "a", "Disk full"), e.ruleT(t, e.org, "b", "API errors")
			x := map[string]string{"team": "x", "dc": "1"}
			e.emitL(t, e.org, a, 1, "firing", t0, x)
			e.passTimes(t, d, w, t0, 0, 2*time.Second)
			waitIssues(t, site, "a ticket for each group", issuesAre(2, 0))
			e.settle(t)
			e.emitL(t, e.org, b, 1, "firing", t0.Add(10*time.Second), x)
			// The second group's message is made after the first one's was delivered.
			e.passTimes(t, d, w, t0, 10*time.Second, 62*time.Second)
			e.settle(t)
			e.passTimes(t, d, w, t0, 122*time.Second)
			e.settle(t)
			if is := site.Issues(); len(is) != 2 || len(is[0].Comments) != 1 || len(is[1].Comments) != 1 {
				t.Errorf("issues %+v, want a comment in each\n%s", is, site.Calls())
			}
		})
		// The worker dies with the ticket made and the group ends: the next one finds the ticket and closes it.
		t.Run(c.Name+"/lost worker", func(t *testing.T) {
			died := make(chan struct{})
			e := newEnv(t, c, func(o *envOptions) {
				o.worker = func(wo *notify.Options) {
					first := make(chan struct{}, 1)
					first <- struct{}{}
					notify.SetTicketSettle(wo, time.Second)
					notify.SetHooks(wo, func(p notify.HookPoint, _ *notify.HookInfo) bool {
						if p != notify.HookAfterSend {
							return true
						}
						select {
						case <-first:
							close(died)
							return false
						default:
							return true
						}
					}, nil)
				}
			})
			site := notifytest.JiraSites().NewSite(t, notifytest.SiteOptions{})
			notifytest.SeedContactPoint(t, e.db, e.sec, e.org, notifytest.ContactPoint{Name: "jira", UID: "jira", Retries: 3, Default: true,
				TimeoutSeconds: 1, Hook: notifytest.Hook{Kind: "jira", Token: site.Token, Jira: site.Settings(nil)}})
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.fireLegacy(t, d, w, r, t0)
			<-died
			e.resolveLegacy(t, d, w, r, t0.Add(5*time.Second))
			waitIssues(t, site, "the end", issuesAre(1, 1))
			e.settle(t)
			if n := site.Count(http.MethodPost, "/issue"); n != 1 {
				t.Errorf("%d creates, want 1", n)
			}
			// The history has both messages: the lost one, held and then replaced by the end, was not delivered, so
			// its alert counts as told to nobody.
			if got := e.q(`SELECT string_agg(reason || ':' || outcome || ':' || (finished_at IS NOT NULL), ' ' ORDER BY at, job_id) FROM notification_job_log
				WHERE org_id = $1`, uuid.UUID(e.org)); got != "first:expired:true all_resolved:delivered:true" {
				t.Errorf("history %s", got)
			}
		})
	}
}
