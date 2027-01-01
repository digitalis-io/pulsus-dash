//go:build itest

package contacts_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/contacts"
	"github.com/digitalis-io/pulsus-dash/server/internal/auditlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:audit-masks-email (T11-017, T18): the audit log has no address and no name of a person from a contact point, in whatever form they are
// written and however a change is cut. The contact point keeps them.
func TestAuditMasksEmail(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			body := func(name, kind string, settings map[string]any) string {
				return cp{UID: "mail", Name: name, Integrations: []map[string]any{{"uid": "my-" + kind, "kind": kind, "settings": settings}}}.json(t)
			}
			mail := func(from, user string, to, cc []string) map[string]any {
				return map[string]any{"host": "relay.example.test", "port": 465, "security": "tls", "from": from, "to": to, "cc": cc,
					"auth": map[string]any{"username": user, "password": value("pw-0123456789")}}
			}
			steps := []string{
				body("One", "email", mail(`"Ada Lovelace" <ada@example.test>`, "relay-ada", []string{"ops@bücher.example.test", "ops@[192.0.2.1]", "root@mailhost"}, []string{`"grace hopper"@example.test`})),
				body("One", "email", mail(`"Ada Lovelace" <ada@example.test>`, "relay-ada", []string{"ops@bücher.example.test", "linus@otherhost", "root@mailhost"}, []string{`"grace hopper"@example.test`})),
				body("Ask joan@example.test", "jira", map[string]any{"deployment": "cloud", "url": "https://jira.example.test", "email": "margaret@example.test", "token": value("token-0123456789"),
					"project": "OPS", "issueType": "Task", "resolvedStatus": "Done"}),
			}
			if r := e.do(t, http.MethodPost, cpRoute, steps[0]); r.status != http.StatusCreated {
				t.Fatalf("create: %d %s", r.status, r.raw)
			}
			if kept := e.stored(t, "mail"); !strings.Contains(kept, "Ada Lovelace") || !strings.Contains(kept, "root@mailhost") {
				t.Errorf("the contact point lost its addresses: %s", kept)
			}
			for i, s := range steps[1:] {
				if r := e.do(t, http.MethodPut, cpRoute+"/mail", s, "If-Match", []string{`"1"`, `"2"`}[i]); r.status != http.StatusOK {
					t.Fatalf("change %d: %d %s", i+1, r.status, r.raw)
				}
			}
			all := ""
			for _, a := range storetest.AuditEntries(t, e.tdb.SuperURL, e.org) {
				all += a.Action + " " + string(a.Diff) + "\n"
			}
			for _, s := range []string{"@", "Ada", "Lovelace", "relay-ada", "cher.example", "192.0.2.1", "mailhost", "grace", "linus", "otherhost", "joan", "margaret", "v1:", "v2:"} {
				if strings.Contains(all, s) {
					t.Errorf("the log has %q", s)
				}
			}
			for _, s := range []string{"[redacted-email]", `"relay": "[redacted-hash]"`, `"path": "/integrations/0/settings/binding", "value": "[redacted-hash]"`, "relay.example.test", "https://jira.example.test", `"Ask [redacted-email]"`} {
				if !strings.Contains(all, s) {
					t.Errorf("the log doesn't have %q", s)
				}
			}
			// What an administrator is answered has no secret either.
			pol, err := redact.NewLoader(redact.LoaderOptions{})
			if err != nil {
				t.Fatal(err)
			}
			vs, _, err := auditlog.New(e.db, pol).AuditEntries(itestCtx(t), &core.RequestCtx{Org: e.org}, core.AuditFilter{}, 50)
			if err != nil || len(vs) < 6 {
				t.Fatalf("%d entries, %v", len(vs), err)
			}
			for _, v := range vs {
				one, err := auditlog.New(e.db, pol).AuditEntry(itestCtx(t), &core.RequestCtx{Org: e.org}, v.At)
				if err != nil {
					t.Fatal(err)
				}
				for _, s := range []string{"pw-0123456789", "token-0123456789", "@example", "Lovelace"} {
					if strings.Contains(string(one.Diff)+string(one.Values), s) {
						t.Errorf("%s answers %q", v.Action, s)
					}
				}
			}
			if t.Failed() {
				t.Log(all)
			}
			verifyChain(t, e)
		})
	}
}

// itest:audit-subjects (T11-017), of contact points, those that the server makes too.
func TestAuditSubjects(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.worker(t)
			rc := newReceiver(t, func(_ int, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
			ids := map[uuid.UUID]string{uuid.Nil: "nothing"}
			ok := func(what string, r resp) {
				t.Helper()
				if r.status >= 300 {
					t.Fatalf("%s: %d %s", what, r.status, r.raw)
				}
			}
			body := func(name string) string {
				b := newCP("one", 5, map[string]any{"url": value(rc.urlOf(t, 41)), "tls": map[string]any{"caCertPem": rc.pemOf()}})
				b.Name = name
				return b.json(t)
			}
			ok("create", e.do(t, http.MethodPost, cpRoute, body("One")))
			ids[e.cpID(t, "one")] = "first"
			ok("create a fallback", e.do(t, http.MethodPost, cpRoute, fallbackBody("two", `,"isFallback":true`)))
			ids[e.cpID(t, "two")] = "fallback"
			ok("change", e.do(t, http.MethodPut, cpRoute+"/one", body("Two"), "If-Match", `"1"`))
			ok("role", e.moveRole(t, "one", "fallback", "two"))
			ok("test", e.test(t, "one", "a1"))
			ok("role away", e.do(t, http.MethodPut, cpRoute+"/one", strings.Replace(body("Two"), `"name"`, `"isFallback":false,"name"`, 1), "If-Match", `"3"`))
			ok("delete", e.do(t, http.MethodDelete, cpRoute+"/one", "", "If-Match", `"4"`))
			ok("again", e.do(t, http.MethodPost, cpRoute, body("Three")))
			ids[e.cpID(t, "one")] = "second"
			e.createTemplate(t, "page", "x")

			f := e.takeLease(t)
			provision := func(token string) {
				t.Helper()
				if st, _, err := e.provision(t, f, &contacts.HeartbeatSpec{URL: hbURL, Token: token}); err != nil || st != core.DeploymentProvisioned {
					t.Fatalf("provision: %v %v", st, err)
				}
			}
			provision(hbToken)
			ids[e.cpID(t, core.DeploymentHeartbeatUID)] = "heartbeat"
			provision("tok-two-654321")
			ok("delete the heartbeat", e.do(t, http.MethodDelete, cpRoute+"/"+core.DeploymentHeartbeatUID, "", "If-Match", `"2"`))
			provision(hbToken)

			var got []string
			for _, a := range storetest.AuditEntries(t, e.tdb.SuperURL, e.org) {
				if a.ResourceKind != "secret" || a.Subject != uuid.Nil {
					got = append(got, a.Action+": "+ids[a.Subject])
				}
			}
			want := []string{"contact_point.create: first", "contact_point.create: fallback", "contact_point.update: first", "contact_point.update: fallback", "contact_point.update: first", "contact_point.test: first", "contact_point.update: first",
				"contact_point.delete: first", "contact_point.uid.free: first", "contact_point.create: second", "notification_template.create: nothing",
				"contact_point.create: heartbeat", "contact_point.update: heartbeat", "contact_point.delete: heartbeat", "contact_point.restore: heartbeat"}
			if !slices.Equal(got, want) {
				g, _ := json.MarshalIndent(got, "", " ")
				t.Errorf("entries: %s\nwant %q", g, want)
			}
			verifyChain(t, e)
		})
	}
}
