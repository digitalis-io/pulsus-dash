//go:build itest

package gateway_test

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed/feedtest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:actor-names (#60 §6): who made a board, a rule version, a policy, or acknowledged or resolved something is
// named in every answer and in the live feed, also after the user was renamed or disabled. What the local user did
// before reads as it did, byte for byte.
func TestActorNames(t *testing.T) {
	rbacClusters(t, func(t *testing.T, e *rbacEnv) {
		edie := uuid.New()
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO users (org_id, id, email, display_name, role) VALUES ($1, $2, 'edie@example.org', 'Edie Falk', 'admin')", e.org, edie)
		inc := uuid.New()
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
			VALUES ($1, $2, 1, 'Checkout', 'SEV2', 'open', now(), now(), now())`, e.org, inc)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, joined_at, last_enter_at, active)
			VALUES ($1, $2, $3, int8send(1::bigint), now(), now(), true)`, e.org, inc, e.rID)
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO incident_grouper_state (org_id, after_id, fencing, updated_at) VALUES ($1, 0, 1, now())", e.org)

		who, actor := core.LocalPrincipal, core.LocalActor()
		pol, err := redact.NewLoader(redact.LoaderOptions{})
		if err != nil {
			t.Fatal(err)
		}
		hist := history.New(e.db, pol, e.sec)
		hub := feed.New(feed.Options{DB: e.db, Policies: pol, Secrets: e.sec, RuleRead: core.AllRuleIDsReadable, Logger: slog.New(slog.DiscardHandler), Now: time.Now})
		done := make(chan struct{})
		go func() { defer close(done); _ = hub.Run(t.Context()) }()
		t.Cleanup(func() { <-done })
		h := gateway.New(gateway.Deps{Logger: slog.New(slog.DiscardHandler), AlertRules: rules.New(e.db, nil), Boards: e.boards, Folders: e.boards, AlertHistory: hist,
			AlertIncidents: hist, AlertFeed: hub, Policies: policy.NewService(policy.Options{DB: e.db}), Redaction: redact.NewService(e.db, nil), Org: e.org,
			Identify: func(*http.Request) (core.Principal, core.Actor) { return who, actor }})
		do := func(method, path, body string, kv ...string) string {
			t.Helper()
			if strings.Contains(path, "WINDOW") { // the alert fires since before it
				now := time.Now()
				path = strings.Replace(path, "WINDOW", fmt.Sprintf("?from=%d&to=%d", now.Add(-5*time.Minute).UnixMilli(), now.UnixMilli()), 1)
			}
			r := call(t, h, "", method, path, []byte(body), kv...)
			if r.status > 299 {
				t.Fatalf("%s %s: %d %s", method, path, r.status, r.raw)
			}
			return string(r.raw)
		}
		const api = "/api/dash/v1"
		instances := do("GET", api+"/alerting/instances", "")
		var list struct {
			Items []struct{ Instance string }
		}
		if json.Unmarshal([]byte(instances), &list) != nil || len(list.Items) != 1 {
			t.Fatalf("instances: %s", instances)
		}
		inst := rbacRules + "/" + e.r + "/instances/" + list.Items[0].Instance
		reads := map[string]string{"the board": api + "/boards/" + e.b, "the boards": api + "/boards", "the rule": rbacRules + "/" + e.r, "the instance": inst,
			"the instances": api + "/alerting/instances", "the history": rbacRules + "/" + e.r + "/historyWINDOW", "the events": api + "/alerting/eventsWINDOW",
			"the incidents": api + "/alerting/incidents?status=all", "the incident": api + "/alerting/incidents/INC-1", "the policy": api + "/alerting/notification-policy",
			"the redaction policy": api + "/redaction-policy"}

		// The local user first: no name is added, and none is looked up.
		do("POST", inst+"/ack", "")
		do("POST", api+"/alerting/incidents/INC-1/ack", "")
		for what, path := range reads {
			if b := do("GET", path, ""); strings.Contains(b, "ByName") || strings.Contains(b, "Edie") {
				t.Errorf("%s of the local user: %s", what, b)
			}
		}
		if b := do("GET", reads["the board"], ""); !strings.Contains(b, `"updated_by":{"kind":"local","name":"Local user"}`) {
			t.Errorf("the local user's board: %s", b)
		}
		do("POST", inst+"/unack", "")
		do("POST", api+"/alerting/incidents/INC-1/unack", "")

		srv := httptest.NewServer(h)
		t.Cleanup(srv.Close)
		c, err := feedtest.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+api+"/alerting/feed", srv.URL)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		for _, m := range []string{`{"type":"alerts.subscribe","id":"a","filter":{"ruleUids":["` + e.r + `"]}}`, `{"type":"incidents.subscribe","id":"i"}`} {
			if err := c.Send([]byte(m)); err != nil {
				t.Fatal(err)
			}
		}
		var unread []string // frames that came before the one waited for: the two subscriptions answer in any order
		frame := func(what string, parts ...string) {
			t.Helper()
			is := func(m string) bool {
				return !slices.ContainsFunc(parts, func(p string) bool { return !strings.Contains(m, p) })
			}
			if i := slices.IndexFunc(unread, is); i >= 0 {
				unread = slices.Delete(unread, i, i+1)
				return
			}
			for end := time.Now().Add(20 * time.Second); time.Now().Before(end); {
				m, err := c.Read(time.Until(end))
				if err != nil {
					break
				}
				if is(string(m)) {
					return
				}
				unread = append(unread, string(m))
			}
			t.Errorf("%s: no frame with %v in\n%s", what, parts, strings.Join(unread, "\n"))
		}
		frame("the snapshot of alerts", `"type":"alerts.snapshot"`, `"last":true`)
		frame("the snapshot of incidents", `"type":"incidents.snapshot"`, `"last":true`)

		// Now Edie.
		who, actor = core.Principal{ID: edie.String(), Name: "Edie Falk", Role: core.RoleAdmin}, core.Actor{Kind: core.ActorUser, ID: edie, Name: "Edie Falk"}
		by := `"ackedByName":"Edie Falk"`
		if b := do("POST", inst+"/ack", ""); !strings.Contains(b, by) {
			t.Errorf("the answer to her ack: %s", b)
		}
		frame("her ack", `"type":"alerts.ack"`, `"actor":{"kind":"user","id":"`+edie.String()+`","name":"Edie Falk"}`)
		if b := do("POST", api+"/alerting/incidents/INC-1/ack", ""); !strings.Contains(b, by) {
			t.Errorf("the answer to her ack of the incident: %s", b)
		}
		frame("her ack of the incident", `"type":"incidents.delta"`, by)
		do("PUT", reads["the board"], `{"spec":{"title":"checkout overview","panels":[],"sections":[]}}`, "If-Match", `"42"`)
		do("PUT", reads["the policy"], `{"groupInterval":"10s","routes":[]}`, "If-Match", `"0"`)
		do("PUT", reads["the redaction policy"], `{"schemaVersion":1,"protectedKeys":["customer_id"]}`, "If-Match", `"0"`)

		check := func(when, name string) {
			t.Helper()
			author := fmt.Sprintf(`{"id":%q,"kind":"user","name":%q}`, edie, name)
			for what, want := range map[string]string{"the board": author, "the boards": author, "the policy": author, "the redaction policy": author,
				"the instance": `"ackedByName":"` + name + `"`, "the instances": `"ackedByName":"` + name + `"`, "the events": `"ackedByName":"` + name + `"`,
				"the incidents": `"ackedByName":"` + name + `"`, "the incident": `"ackedByName":"` + name + `"`,
				"the history": `"name":"` + name + `"`} {
				b := do("GET", reads[what], "")
				if strings.HasPrefix(want, "{") { // members in any order
					ok := strings.Contains(b, `"kind":"user"`) && strings.Contains(b, `"name":"`+name+`"`) && strings.Contains(b, edie.String())
					if !ok {
						t.Errorf("%s, %s: %s, want the author %s", what, when, b, want)
					}
				} else if !strings.Contains(b, want) {
					t.Errorf("%s, %s: %s, want %s", what, when, b, want)
				}
			}
		}
		check("by Edie", "Edie Falk")
		var ev struct {
			Items []struct {
				Rule     struct{ UID string }
				Instance string
				At       int64
			}
		}
		if err := json.Unmarshal([]byte(do("GET", reads["the events"], "")), &ev); err != nil || len(ev.Items) != 1 {
			t.Fatalf("events: %v %+v", err, ev)
		}
		one := fmt.Sprintf("%s/alerting/events/%s/%s/%d", api, ev.Items[0].Rule.UID, ev.Items[0].Instance, ev.Items[0].At)
		if b := do("GET", one, ""); !strings.Contains(b, by) || !strings.Contains(b, `"name":"Edie Falk"`) {
			t.Errorf("the event: %s", b)
		}
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE users SET active = false, role = 'viewer', display_name = 'Edie Falk-Ross' WHERE id = $1", edie)
		check("disabled and renamed", "Edie Falk-Ross")
		do("POST", api+"/alerting/incidents/INC-1/resolve", "")
		if b := do("GET", reads["the incident"], ""); !strings.Contains(b, `"resolvedByName":"Edie Falk-Ross"`) {
			t.Errorf("the resolved incident: %s", b)
		}
	})
}
