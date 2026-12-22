//go:build itest

package notify_test

import (
	"net/http"
	"strings"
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
