package main

import (
	"bytes"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// auditRoute is what a route leaves in the audit log: the actions that it can write, or why it writes none.
type auditRoute struct {
	changes []string
	reads   string // it changes nothing that is kept
	own     string // it changes a preference that nobody else sees
}

func changes(actions ...string) auditRoute { return auditRoute{changes: actions} }

func reads(why string) auditRoute { return auditRoute{reads: why} }

const (
	runsQuery = "runs a query, and its body is the query"
	previews  = "works out what would be, and writes nothing"
)

// auditRoutes has every route of the server that isn't a GET, and the GETs that write an entry (docs/server/audit-log.md#a-new-route). A new one is entered here, and TestAuditEveryChange carries it out if it changes something.
var auditRoutes = map[string]auditRoute{
	"POST /auth/password":        changes("session.open", "user.password_change"),
	"POST /auth/logout":          changes("session.close"),
	"POST /auth/password/change": changes("user.password_change"),

	"POST /api/dash/v1/users":                        changes("user.create"),
	"PATCH /api/dash/v1/users/{id}":                  changes("user.update"),
	"POST /api/dash/v1/users/{id}/password":          changes("user.password_reset"),
	"POST /api/dash/v1/users/{id}/boards/share":      changes("user.boards_share"),
	"DELETE /api/dash/v1/users/{id}/boards":          changes("user.boards_delete"),
	"POST /api/dash/v1/service-accounts":             changes("service_account.create"),
	"PATCH /api/dash/v1/service-accounts/{id}":       changes("service_account.update"),
	"POST /api/dash/v1/service-accounts/{id}/tokens": changes("token.create"),
	"DELETE /api/dash/v1/tokens/{id}":                changes("token.revoke"),
	"POST /api/dash/v1/me/tokens":                    changes("token.create"),
	"DELETE /api/dash/v1/me/tokens/{id}":             changes("token.revoke"),
	"PUT /api/dash/v1/me/starred-boards/{uid}":       {own: "the caller's own stars"},
	"DELETE /api/dash/v1/me/starred-boards/{uid}":    {own: "the caller's own stars"},
	"PUT /api/dash/v1/me/recent-boards/{uid}":        {own: "which boards the caller opened last"},
	"GET /api/dash/v1/audit/export":                  changes("audit.export"),
	"POST /api/dash/v1/csp-report":                   reads("a browser's report, which goes to the server's log"),
	"PUT /api/dash/v1/redaction-policy":              changes("redaction_policy.create", "redaction_policy.update"),
	"POST /api/dash/v1/redaction-policy/test":        reads(previews),
	"POST /api/dash/v1/audit/check":                  reads("follows the chain of the log"),
	"PUT /api/dash/v1/retention/{domain}":            changes("retention_policy.update"),

	"POST /api/dash/v1/boards":                            changes("board.create", "board.uid.free"),
	"PUT /api/dash/v1/boards/{uid}":                       changes("board.update"),
	"DELETE /api/dash/v1/boards/{uid}":                    changes("board.delete"),
	"PUT /api/dash/v1/boards/{uid}/folder":                changes("board.move"),
	"POST /api/dash/v1/boards/{uid}/versions/{n}/restore": changes("board.restore"),
	"POST /api/dash/v1/deleted-boards/{uid}/restore":      changes("board.undelete"),
	"POST /api/dash/v1/board-imports/lookup":              reads("looks up which files were imported"),
	"POST /api/dash/v1/folders":                           changes("folder.create", "folder.uid.free"),
	"PATCH /api/dash/v1/folders/{uid}":                    changes("folder.rename", "folder.move"),
	"DELETE /api/dash/v1/folders/{uid}":                   changes("folder.delete"),
	"POST /api/dash/v1/saved-queries":                     changes("saved_query.create"),
	"PATCH /api/dash/v1/saved-queries/{uid}":              changes("saved_query.update"),
	"DELETE /api/dash/v1/saved-queries/{uid}":             changes("saved_query.delete"),
	"POST /api/dash/v1/annotations":                       changes("annotation.create"),
	"DELETE /api/dash/v1/annotations/{id}":                changes("annotation.delete"),

	"POST /api/dash/v1/alerting/rules":                                                changes("alert_rule.create", "alert_rule.restore"),
	"POST /api/dash/v1/alerting/rules/batch":                                          changes("alert_rule.create"),
	"POST /api/dash/v1/alerting/rules/import":                                         changes("alert_rule.import.create", "alert_rule.import.update", "alert_rule.import.restore"),
	"POST /api/dash/v1/alerting/rules/preview":                                        reads(previews),
	"POST /api/dash/v1/alerting/backtest":                                             reads(previews),
	"POST /api/dash/v1/alerting/backtest/context":                                     reads(previews),
	"PUT /api/dash/v1/alerting/rules/{uid}":                                           changes("alert_rule.update"),
	"DELETE /api/dash/v1/alerting/rules/{uid}":                                        changes("alert_rule.delete"),
	"POST /api/dash/v1/alerting/rules/{uid}/pause":                                    changes("alert_rule.pause"),
	"POST /api/dash/v1/alerting/rules/{uid}/resume":                                   changes("alert_rule.resume"),
	"POST /api/dash/v1/alerting/rules/{uid}/links":                                    changes("alert_rule.pin", "board.update"),
	"DELETE /api/dash/v1/alerting/rules/{uid}/links/{board}/{panel}":                  changes("alert_rule.detach"),
	"POST /api/dash/v1/alerting/rules/{uid}/links/{board}/{panel}/resync":             changes("alert_rule.resync"),
	"POST /api/dash/v1/alerting/rules/{uid}/instances/{instance}/ack":                 changes("alert.ack"),
	"POST /api/dash/v1/alerting/rules/{uid}/instances/{instance}/unack":               changes("alert.unack"),
	"POST /api/dash/v1/alerting/incidents/{id}/ack":                                   changes("incident.ack"),
	"POST /api/dash/v1/alerting/incidents/{id}/unack":                                 changes("incident.unack"),
	"POST /api/dash/v1/alerting/incidents/{id}/resolve":                               changes("incident.resolve"),
	"POST /api/dash/v1/alerting/contact-points":                                       changes("contact_point.create", "contact_point.uid.free", "secret.set"),
	"PUT /api/dash/v1/alerting/contact-points/{uid}":                                  changes("contact_point.update", "secret.set", "secret.replace", "secret.delete"),
	"DELETE /api/dash/v1/alerting/contact-points/{uid}":                               changes("contact_point.delete", "secret.delete"),
	"POST /api/dash/v1/alerting/contact-points/{uid}/roles/{role}":                    changes("contact_point.update"),
	"POST /api/dash/v1/alerting/contact-points/{uid}/integrations/{integration}/test": changes("contact_point.test"),
	"POST /api/dash/v1/alerting/preview":                                              reads(previews),
	"POST /api/dash/v1/alerting/templates/preview":                                    reads(previews),
	"POST /api/dash/v1/alerting/notification-templates":                               changes("notification_template.create"),
	"PUT /api/dash/v1/alerting/notification-templates/{name}":                         changes("notification_template.update"),
	"DELETE /api/dash/v1/alerting/notification-templates/{name}":                      changes("notification_template.delete"),
	"POST /api/dash/v1/alerting/silences":                                             changes("silence.create"),
	"POST /api/dash/v1/alerting/silences/preview":                                     reads(previews),
	"PUT /api/dash/v1/alerting/silences/{uid}":                                        changes("silence.update"),
	"POST /api/dash/v1/alerting/silences/{uid}/end":                                   changes("silence.end"),
	"POST /api/dash/v1/alerting/silences/{uid}/extend":                                changes("silence.extend"),
	"PUT /api/dash/v1/alerting/notification-policy":                                   changes("notification_policy.create", "notification_policy.update"),
	"POST /api/dash/v1/alerting/notification-policy/import":                           changes("notification_policy.import"),
	"POST /api/dash/v1/alerting/routing/simulate":                                     reads(previews),
	"POST /api/dash/v1/alerting/routing/destinations":                                 reads(previews),

	"POST /api/dash/v1/query/promql/range":       reads(runsQuery),
	"POST /api/dash/v1/query/promql/instant":     reads(runsQuery),
	"POST /api/dash/v1/query/logql/range":        reads(runsQuery),
	"POST /api/dash/v1/query/logql/volume":       reads(runsQuery),
	"POST /api/dash/v1/query/logql/patterns":     reads(runsQuery),
	"POST /api/dash/v1/query/logql/fields":       reads(runsQuery),
	"POST /api/dash/v1/query/logql/field-values": reads(runsQuery),
	"POST /api/dash/v1/query/logql/compare":      reads(runsQuery),
	"POST /api/dash/v1/query/logql/places":       reads(runsQuery),
	"POST /api/dash/v1/query/logql/begin":        reads(runsQuery),
	"POST /api/dash/v1/query/traceql/range":      reads(runsQuery),
	"POST /api/dash/v1/variables/values":         reads(runsQuery),
	"POST /api/dash/v1/lists/names":              reads(runsQuery),
	"POST /api/dash/v1/lists/values":             reads(runsQuery),
	"POST /api/dash/v1/prom/lists":               reads(runsQuery),
	"POST /api/dash/v1/prom/label-heads":         reads(runsQuery),
	"POST /api/dash/v1/prom/values":              reads(runsQuery),
	"POST /api/dash/v1/prom/facets":              reads(runsQuery),
	"POST /api/dash/v1/prom/joins":               reads(runsQuery),
	"POST /api/dash/v1/prom/previews":            reads(runsQuery),
	"POST /api/dash/v1/traces/splits":            reads(runsQuery),
	"POST /api/dash/v1/traces/groups":            reads(runsQuery),
	"POST /api/dash/v1/traces/compare":           reads(runsQuery),
	"POST /api/dash/v1/traces/held":              reads(runsQuery),
	"POST /api/dash/v1/traces/held/range":        reads(runsQuery),
	"POST /api/dash/v1/traces/calls":             reads(runsQuery),

	// Not in the API's document.
	"* /assets/*": reads("the files of the client"),
	"* /a/*":      reads("the short link of a push message"),
}

// auditCommands is the same for the commands. "serve" stands for all that a server does by itself.
var auditCommands = map[string]auditRoute{
	"serve":                     changes("secret.set", "secret.create", "retention_policy.converge"),
	"migrate":                   reads("the schema alone once there is an organisation; the first run makes that and its tenant, before anybody can read a log"),
	"config check":              reads("looks at the configuration"),
	"version":                   reads("says the version"),
	"secrets rewrap":            changes("secret.kek_rewrap"),
	"secrets check":             reads("counts the data keys that need a KEK"),
	"secrets recover":           changes("secret.dek_retire"),
	"users add":                 changes("user.create"),
	"users set-password":        changes("user.password_reset"),
	"users set-role":            changes("user.update"),
	"users unlock":              changes("user.unlock"),
	"users list":                reads("lists"),
	"audit check":               reads("follows the chain of the log"),
	"service-accounts add":      changes("service_account.create"),
	"service-accounts disable":  changes("service_account.update"),
	"service-accounts enable":   changes("service_account.update"),
	"service-accounts set-role": changes("service_account.update"),
	"service-accounts list":     reads("lists"),
	"tokens add":                changes("token.create"),
	"tokens revoke":             changes("token.revoke"),
	"tokens list":               reads("lists"),
	"sign-in on":                changes("sign_in.on"),
	"sign-in off":               changes("sign_in.off"),
	"sign-in status":            reads("says whether it is on"),
}

// commandsOf is the commands that the function run of a source file takes: the words of its outer switch, each with those that are looked for inside its case.
func commandsOf(t *testing.T, src []byte) []string {
	t.Helper()
	file, err := parser.ParseFile(token.NewFileSet(), "run.go", src, 0)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	words := func(n ast.Node) []string {
		var found []string
		ast.Inspect(n, func(n ast.Node) bool {
			switch x := n.(type) {
			case *ast.Ident: // the lists that stand elsewhere
				found = append(found, map[string][]string{"accountCommands": accountCommands, "tokenCommands": tokenCommands}[x.Name]...)
			case *ast.BasicLit:
				if w := strings.Trim(x.Value, `"`); regexp.MustCompile(`^[a-z][a-z-]*$`).MatchString(w) {
					found = append(found, w)
				}
			}
			return true
		})
		return found
	}
	for _, d := range file.Decls {
		f, ok := d.(*ast.FuncDecl)
		if !ok || f.Name.Name != "run" {
			continue
		}
		for _, st := range f.Body.List {
			sw, ok := st.(*ast.SwitchStmt)
			if !ok {
				continue
			}
			for _, c := range sw.Body.List {
				clause := c.(*ast.CaseClause) //nolint:forcetypeassert // of a switch
				for _, name := range clause.List {
					subs := words(&ast.BlockStmt{List: clause.Body})
					for _, sub := range subs {
						out = append(out, words(name)[0]+" "+sub)
					}
					if len(subs) == 0 {
						out = append(out, words(name)[0])
					}
				}
			}
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// unit:audit-routes, of the commands: each that run takes is in auditCommands, and in the usage; a new one is told.
func TestAuditCommands(t *testing.T) {
	src, err := os.ReadFile("run.go")
	if err != nil {
		t.Fatal(err)
	}
	have := commandsOf(t, src)
	for _, c := range have {
		if _, ok := auditCommands[c]; !ok {
			t.Errorf("%s: does it change something? Enter it in auditCommands (docs/server/audit-log.md#a-new-route)", c)
		}
		if !strings.Contains(usage, "<"+c+"|") && !strings.Contains(usage, "|"+c+"|") && !strings.Contains(usage, "|"+c+">") {
			t.Errorf("%s isn't in the usage", c)
		}
	}
	for c := range auditCommands {
		if !slices.Contains(have, c) {
			t.Errorf("%s is in auditCommands, and there is no such command", c)
		}
	}
	// This test tells of a new one, wherever it is put in.
	for with, change := range map[string][2]string{"users rename": {`"set-role"}`, `"set-role", "rename"}`}, "secrets forget": {`case "recover":`, "case \"forget\":\n\t\t\t\treturn 0\n\t\t\tcase \"recover\":"}, "undo": {"\tcase \"version\":", "\tcase \"undo\":\n\t\treturn 0\n\tcase \"version\":"}} {
		if !slices.Contains(commandsOf(t, bytes.Replace(src, []byte(change[0]), []byte(change[1]), 1)), with) {
			t.Errorf("%q wouldn't be found", with)
		}
	}
}

// operations is every operation of api/openapi.yaml as "METHOD path".
func operations(t *testing.T) []string {
	t.Helper()
	raw, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]map[string]yaml.Node `yaml:"paths"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	var out []string
	for path, ops := range doc.Paths {
		for method := range ops {
			if slices.Contains([]string{"get", "put", "post", "patch", "delete", "options", "head", "trace"}, method) {
				out = append(out, strings.ToUpper(method)+" "+path)
			}
		}
	}
	slices.Sort(out)
	return out
}

// unit:audit-routes (ENT-017, T11-017): every route that isn't a GET says what it leaves in the audit log, or why nothing. gateway's TestRouteAccess holds that the server has no others.
func TestAuditRoutes(t *testing.T) {
	routes := operations(t)
	guard, err := os.ReadFile("../../internal/gateway/guard.go")
	if err != nil {
		t.Fatal(err)
	}
	byHand := regexp.MustCompile(`(?m)^\t"(\S+ /\S*)":`).FindAllStringSubmatch(string(guard), -1)
	if len(routes) < 150 || len(byHand) == 0 {
		t.Fatalf("%d operations and %d others", len(routes), len(byHand))
	}
	for _, m := range byHand {
		routes = append(routes, m[1])
	}
	for _, r := range routes {
		if _, ok := auditRoutes[r]; !ok && !strings.HasPrefix(r, "GET ") {
			t.Errorf("%s: does it change something? Enter it in auditRoutes (docs/server/audit-log.md#a-new-route)", r)
		}
	}
	for r, x := range auditRoutes {
		if !slices.Contains(routes, r) {
			t.Errorf("%s is in auditRoutes, and there is no such route", r)
		}
		if n := len(x.changes); (n > 0) == (x.reads+x.own != "") || x.reads != "" && x.own != "" {
			t.Errorf("%s: %+v isn't one of the three", r, x)
		}
		for _, a := range x.changes {
			if !slices.ContainsFunc(core.AuditActions, func(k core.AuditAction) bool { return k.Name == a }) {
				t.Errorf("%s: there is no action %s", r, a)
			}
		}
	}
}
