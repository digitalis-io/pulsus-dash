//go:build itest

package contacts_test

import (
	"encoding/json"
	"maps"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestJiraContactPoint (itest:jira-contact-point, ALR-060, ALR-061, ALR-062, #757): a jira integration through
// the API: the token is sealed, bound to its site and account, and read as a status; a test proves the
// sign-in, then makes a ticket marked TEST and closes it; a refused field and a status that cannot be reached
// are named in the test's answer and the 7-day record; a contact point without resolved messages and the
// heartbeat are refused.
func TestJiraContactPoint(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.setActivation(t, "active", -1)
			stub := notifytest.JiraSites()
			one, two := stub.NewSite(t, notifytest.SiteOptions{}), stub.NewSite(t, notifytest.SiteOptions{DataCenter: true})
			w := e.workerWith(t, e.db, 4, nil, e.loopbackPolicy(true), nil)
			integ := func(s *notifytest.JiraSite, token any, change map[string]any) []map[string]any {
				settings := s.Settings(token)
				maps.Copy(settings, change)
				maps.DeleteFunc(settings, func(_ string, v any) bool { return v == nil })
				return []map[string]any{{"uid": "hook", "kind": "jira", "settings": settings}}
			}
			delivery := map[string]any{"timeoutSeconds": 5}
			create := func(uid string, i []map[string]any) resp {
				t.Helper()
				return e.create(t, cp{UID: uid, Name: uid, Delivery: delivery, Integrations: i})
			}
			save := func(version string, i []map[string]any) resp {
				return e.do(t, http.MethodPut, cpRoute+"/oncall", cp{UID: "oncall", Name: "oncall", Delivery: delivery, Integrations: i}.json(t), "If-Match", `"`+version+`"`)
			}
			refused := func(what string, r resp, field string) {
				t.Helper()
				if r.status != http.StatusUnprocessableEntity || !contains(fields(r), field) {
					t.Errorf("%s: %d %s, want 422 %s", what, r.status, r.raw, field)
				}
			}
			test := func(uid string) resp { return e.test(t, uid, "hook") }

			r := create("oncall", integ(one, value(one.Token), nil))
			slotsOnlyRefs(t, e.stored(t, "oncall"), "/token")
			var got struct {
				Integrations []struct {
					Settings struct {
						URL, Email, Project string
						Token               map[string]any
					}
				}
			}
			if err := json.Unmarshal(r.raw, &got); err != nil || len(got.Integrations) != 1 || got.Integrations[0].Settings.URL != one.URL ||
				got.Integrations[0].Settings.Email != one.Email || got.Integrations[0].Settings.Token["last4"] != one.Token[len(one.Token)-4:] {
				t.Errorf("created %s (%v), want its settings and the token's status", r.raw, err)
			}
			if p := e.do(t, http.MethodPut, cpRoute+"/oncall", string(e.do(t, http.MethodGet, cpRoute+"/oncall", "").raw), "If-Match", `"1"`); p.body["changed"] != false {
				t.Errorf("PUT of the GET body: %d %s, want it unchanged", p.status, p.raw)
			}
			refused("a project that is no key", e.do(t, http.MethodPost, cpRoute, cp{UID: "bad", Name: "bad", Integrations: integ(one, value(one.Token), map[string]any{"project": "ops"})}.json(t)),
				"/integrations/0/settings/project contact.project.invalid")

			if r := test("oncall"); r.body["outcome"] != "success" || r.body["kind"] != "jira" || num(r.body["status"]) != 204 {
				t.Errorf("test send: %s", r.raw)
			}
			if is := one.Issues(); len(is) != 1 || !is[0].Done() || !strings.HasPrefix(is[0].Summary(), "[TEST] ") || string(is[0].Fields["priority"]) != `{"name":"Low"}` {
				t.Errorf("issues %+v, want one TEST ticket, done", is)
			}
			if calls := one.Calls(); !strings.HasPrefix(calls, "GET /myself\nPOST /issue\n") {
				t.Errorf("a test's requests:\n%s\nwant /myself first", calls)
			}

			// The token belongs to its site and account.
			refused("another site without the token", save("1", integ(two, nil, map[string]any{"token": nil})), "/integrations/0/settings/token contact.secret.rebind_required")
			refused("another email without the token", save("1", integ(one, nil, map[string]any{"token": nil, "email": "b@example.test"})),
				"/integrations/0/settings/token contact.secret.rebind_required")

			// The site changes while an alert fires: the group gets a ticket there, and the old id is never asked for.
			id := uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE uid = 'oncall'"))
			fire := func(what string) {
				t.Helper()
				job, _ := notifytest.Enqueue(t, e.db, e.org, id, notifytest.Job{Notification: notifytest.Fixture(1), IntegrationKind: "jira"})
				waitFor(t, 20*time.Second, what, func() bool {
					return storetest.QueryString(t, e.tdb.SuperURL, "SELECT status FROM delivery_jobs WHERE id = $1", job) != "pending"
				})
			}
			fire("a ticket at the first site")
			if r := save("1", integ(one, nil, map[string]any{"token": nil, "project": "WEB"})); r.status != http.StatusOK {
				t.Errorf("another project with the kept token: %d %s", r.status, r.raw)
			}
			if r := save("2", integ(two, value(two.Token), nil)); r.status != http.StatusOK {
				t.Errorf("another site with its token: %d %s", r.status, r.raw)
			}
			before := len(one.Requests())
			fire("a ticket at the second site")
			if len(one.Issues()) != 2 || len(one.Requests()) != before || len(two.Issues()) != 1 || two.Count(http.MethodGet, "/issue/{id}") != 0 {
				t.Errorf("first site %d issues, second %d:\n%s", len(one.Issues()), len(two.Issues()), two.Calls())
			}

			// A token that may not read its own account would fail later, where nobody looks: the test says so.
			narrow := stub.NewSite(t, notifytest.SiteOptions{})
			narrow.Unscope()
			create("narrow", integ(narrow, value(narrow.Token), nil))
			if r := test("narrow"); r.body["outcome"] != "failed" || num(r.body["status"]) != 403 || len(narrow.Issues()) != 0 {
				t.Errorf("a token without the scope: %s, %d issues; want failed 403 and none", r.raw, len(narrow.Issues()))
			}
			week := func(uid string) (reason, field any) {
				t.Helper()
				g := e.do(t, http.MethodGet, cpRoute+"/"+uid, "")
				h, _ := g.body["health"].(map[string]any)
				wk, _ := h["week"].(map[string]any)
				f, _ := wk["lastFailure"].(map[string]any)
				return f["reason"], f["field"]
			}
			strict := stub.NewSite(t, notifytest.SiteOptions{Required: []string{"customfield_10042"}})
			create("strict", integ(strict, value(strict.Token), nil))
			if r := test("strict"); r.body["outcome"] != "failed" || num(r.body["status"]) != 400 || r.body["reason"] != "ticket_field" || r.body["field"] != "customfield_10042" {
				t.Errorf("a required field: %s", r.raw)
			}
			id = uuid.MustParse(storetest.QueryString(t, e.tdb.SuperURL, "SELECT id::text FROM contact_points WHERE uid = 'strict'"))
			fire("the refusal")
			if reason, field := week("strict"); reason != "ticket_field" || field != "customfield_10042" {
				t.Errorf("the 7-day record: %v %v, want the field", reason, field)
			}
			fixed := stub.NewSite(t, notifytest.SiteOptions{Required: []string{"customfield_10042"}})
			create("fixed", integ(fixed, value(fixed.Token), map[string]any{"extraFields": []map[string]string{{"key": "customfield_10042", "value": `{"value":"Platform"}`}}}))
			if r := test("fixed"); r.body["outcome"] != "success" {
				t.Errorf("with the field: %s", r.raw)
			}
			create("stuck", integ(one, value(one.Token), map[string]any{"resolvedStatus": "Resolved"}))
			if r := test("stuck"); r.body["outcome"] != "failed" || r.body["reason"] != "ticket_not_closed" || r.body["field"] != nil {
				t.Errorf("a status that cannot be reached: %s", r.raw)
			}
			if is := one.Issues(); is[len(is)-1].Done() {
				t.Errorf("the last test's ticket %+v, want it open", is[len(is)-1])
			}
			// A test that made its ticket and then fails otherwise says that the ticket is open (code review r1 #6).
			for name, a := range map[string]notifytest.JiraAnswer{"denied": {Status: http.StatusForbidden}, "cut": {Drop: true}} {
				s := stub.NewSite(t, notifytest.SiteOptions{Answer: func(m, p string, _ int) notifytest.JiraAnswer {
					if m == http.MethodGet && p == "/issue/{id}/transitions" {
						return a
					}
					return notifytest.JiraAnswer{}
				}})
				create(name, integ(s, value(s.Token), nil))
				if r := test(name); r.body["outcome"] != "failed" || r.body["reason"] != "ticket_open" || len(s.Issues()) != 1 {
					t.Errorf("a test that is %s after its create: %s, want ticket_open", name, r.raw)
				}
			}
			w.stop()

			// It must always send resolves, and cannot be the heartbeat.
			quiet := cp{UID: "quiet", Name: "quiet", Delivery: map[string]any{"sendResolved": false}, Integrations: integ(one, value(one.Token), nil)}
			refused("create with sendResolved false", e.do(t, http.MethodPost, cpRoute, quiet.json(t)), "/delivery/sendResolved contact.delivery.sendResolved.jira")
			b, err := json.Marshal(map[string]any{"uid": "beat", "name": "Beat", "isHeartbeat": true, "integrations": integ(one, value(one.Token), nil)})
			if err != nil {
				t.Fatal(err)
			}
			refused("create a heartbeat", e.do(t, http.MethodPost, cpRoute, string(b)), "/isHeartbeat contact.isHeartbeat.jira")
			for _, k := range []string{one.Token, two.Token, narrow.Token, strict.Token, fixed.Token} {
				secretstest.AssertAbsent(t, []byte(k), e.dump(t)...)
			}
		})
	}
}
