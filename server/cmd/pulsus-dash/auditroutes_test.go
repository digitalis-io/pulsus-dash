package main

import (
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
