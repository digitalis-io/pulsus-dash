package gateway

import (
	"bytes"
	"encoding/json"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"go.yaml.in/yaml/v3"
)

// unit:permission-declared (T06-023 declaration): every data operation declares query.read and
// the tenant parameter.
func TestPermissionDeclared(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	type param struct {
		Ref      string `yaml:"$ref"`
		Name     string `yaml:"name"`
		In       string `yaml:"in"`
		Required bool   `yaml:"required"`
		Schema   struct {
			Pattern string `yaml:"pattern"`
		} `yaml:"schema"`
	}
	var spec struct {
		Paths map[string]map[string]struct {
			OperationID string  `yaml:"operationId"`
			Permission  string  `yaml:"x-permission"`
			Parameters  []param `yaml:"parameters"`
		} `yaml:"paths"`
		Components struct {
			Parameters map[string]param `yaml:"parameters"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{"postPromqlRange": false, "postPromqlInstant": false, "getPromLabels": false,
		"getPromLabelValues": false, "getPromSeries": false, "getPromMetadata": false, "getDatasourceCheck": false,
		"postLogqlRange": false, "postLogqlVolume": false, "postLogqlPatterns": false, "postLogqlFields": false, "postLogqlFieldValues": false, "postLogqlCompare": false, "postLogqlPlaces": false,
		"getPromCardinality": false, "getPromMetricCardinality": false, "getLogsLabels": false, "getLogsLabelValues": false, "getLogsSeries": false,
		"postTraceqlRange": false, "getTraceTags": false, "getTraceTagValues": false}
	for path, ops := range spec.Paths {
		for method, op := range ops {
			if _, ok := want[op.OperationID]; !ok {
				continue
			}
			want[op.OperationID] = true
			if op.Permission != "query.read" {
				t.Errorf("%s %s: x-permission %q, want query.read", method, path, op.Permission)
			}
			tenant := false
			for _, p := range op.Parameters {
				if name, ok := strings.CutPrefix(p.Ref, "#/components/parameters/"); ok {
					p = spec.Components.Parameters[name]
				}
				if p.Name == "tenant" && p.In == "query" && p.Required && p.Schema.Pattern == "^[a-z0-9-]{1,40}$" {
					tenant = true
				}
			}
			if !tenant {
				t.Errorf("%s %s: no required tenant query parameter with the slug pattern", method, path)
			}
		}
	}
	for id, found := range want {
		if !found {
			t.Errorf("operation %s is not in the spec", id)
		}
	}
}

// unit:rule-permission-declared (T06-023 declaration): the alert rule operations declare their
// x-permission (plan #524 §3.6), and every T16 §5.3 operation present after #530 its §3.5
// permission; the detach route lists its alternatives in x-permission-any and, like every
// hand-written route, is excluded from the generated server.
func TestRulePermissionDeclared(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Paths map[string]map[string]struct {
			OperationID   string   `yaml:"operationId"`
			Permission    string   `yaml:"x-permission"`
			PermissionAny []string `yaml:"x-permission-any"`
		} `yaml:"paths"`
	}
	if err := yaml.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"listAlertRules": "alert.rule.read", "createAlertRule": "alert.rule.write", "getAlertRule": "alert.rule.read",
		"updateAlertRule": "alert.rule.write", "deleteAlertRule": "alert.rule.write",
		"listAlertRuleVersions": "alert.rule.read", "getAlertRuleVersion": "alert.rule.read",
		"pauseAlertRule": "alert.rule.write", "resumeAlertRule": "alert.rule.write",
		"previewAlertRule": "alert.rule.write", "detachAlertRuleLink": "alert.rule.write",
		"getAlertInstance": "alert.rule.read", "getAlertRuleHistory": "alert.rule.read", "listAlertNotifications": "alert.rule.read",
		"listAlertInstances": "alert.rule.read", "getBoardAlertOverlays": "board.read", "openAlertLink": "alert.rule.read",
		"pinAlertRuleLink": "alert.rule.write", "getAlertRuleLinkDrift": "alert.rule.read", "resyncAlertRuleLink": "alert.rule.write",
		"runAlertBacktest": "alert.rule.write", "getAlertBacktestContext": "alert.rule.write",
		"exportAlertRules": "alert.rule.read", "importAlertRules": "alert.rule.write", "listAlertEvents": "alert.rule.read",
	}
	underRules := map[string]bool{"listAlertInstances": false, "listAlertEvents": false, "getBoardAlertOverlays": false, "openAlertLink": false,
		"runAlertBacktest": false, "getAlertBacktestContext": false}
	found := map[string]bool{}
	for path, ops := range spec.Paths {
		for method, op := range ops {
			perm, ok := want[op.OperationID]
			if !ok {
				continue
			}
			found[op.OperationID] = true
			if op.Permission != perm {
				t.Errorf("%s %s (%s): x-permission %q, want %q", method, path, op.OperationID, op.Permission, perm)
			}
			if _, other := underRules[op.OperationID]; !other && !strings.HasPrefix(path, "/api/dash/v1/alerting/rules") {
				t.Errorf("%s: path %s, want under /api/dash/v1/alerting/rules", op.OperationID, path)
			}
			wantAny := []string(nil)
			if op.OperationID == "detachAlertRuleLink" {
				wantAny = []string{"alert.rule.write", "board.write"}
				if path != "/api/dash/v1/alerting/rules/{uid}/links/{board}/{panel}" || method != "delete" {
					t.Errorf("detachAlertRuleLink: %s %s", method, path)
				}
			}
			if !slices.Equal(op.PermissionAny, wantAny) {
				t.Errorf("%s: x-permission-any %v, want %v", op.OperationID, op.PermissionAny, wantAny)
			}
		}
	}
	for id := range want {
		if !found[id] {
			t.Errorf("operation %s is not in the spec", id)
		}
	}
	cfg, err := os.ReadFile("../../oapi-codegen.yaml")
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"detachAlertRuleLink", "pinAlertRuleLink", "getAlertRuleLinkDrift", "resyncAlertRuleLink",
		"runAlertBacktest", "getAlertBacktestContext", "exportAlertRules", "importAlertRules", "listAlertEvents"} {
		if !regexp.MustCompile(`exclude-operation-ids: \[[^\]]*\b` + id + `\b`).Match(cfg) {
			t.Errorf("%s is not excluded from the generated server", id)
		}
	}
}

// TestOpenAPISecretComponents (#571 §3.4, T18-020): the four secret components exist; the read
// form is closed and has no value.
func TestOpenAPISecretComponents(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	type schema struct {
		Type                 any                       `yaml:"type"`
		AdditionalProperties any                       `yaml:"additionalProperties"`
		Required             []string                  `yaml:"required"`
		Properties           map[string]map[string]any `yaml:"properties"`
		OneOf                []map[string]any          `yaml:"oneOf"`
	}
	var spec struct {
		Components struct {
			Schemas map[string]schema `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	s := spec.Components.Schemas
	for _, name := range []string{"SecretInput", "SecretValue", "SecretKeep", "SecretStatus"} {
		if _, ok := s[name]; !ok {
			t.Errorf("component %s is missing", name)
		}
	}
	st := s["SecretStatus"]
	if st.AdditionalProperties != false {
		t.Error("SecretStatus is not closed (additionalProperties: false)")
	}
	if _, ok := st.Properties["value"]; ok {
		t.Error("SecretStatus has a value property")
	}
	if len(st.Required) != 1 || st.Required[0] != "set" {
		t.Errorf("SecretStatus required = %v, want [set]", st.Required)
	}
	if l4 := st.Properties["last4"]; l4 == nil || l4["maxLength"] != 4 {
		t.Errorf("SecretStatus.last4 = %v, want maxLength 4", l4)
	}
	for _, name := range []string{"SecretValue", "SecretKeep"} {
		if s[name].AdditionalProperties != false {
			t.Errorf("%s is not closed", name)
		}
	}
	if v := s["SecretValue"].Properties["value"]; v == nil || v["maxLength"] != 16384 || v["minLength"] != 1 {
		t.Errorf("SecretValue.value = %v, want 1..16384", v)
	}
	if n := len(s["SecretInput"].OneOf); n != 4 {
		t.Errorf("SecretInput oneOf has %d branches, want 4 (value, keep, status echo, null)", n)
	}
}

// TestContactPointPermissionDeclared (T06-023 declaration): the six contact-point operations
// declare their x-permission (#600 §3.1).
func TestContactPointPermissionDeclared(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Paths map[string]map[string]struct {
			OperationID string `yaml:"operationId"`
			Permission  string `yaml:"x-permission"`
		} `yaml:"paths"`
	}
	if err := yaml.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"listContactPoints": "alert.contact.read", "createContactPoint": "alert.contact.write", "getContactPoint": "alert.contact.read",
		"updateContactPoint": "alert.contact.write", "deleteContactPoint": "alert.contact.write",
		"testContactPointIntegration": "alert.contact.write", "previewTemplates": "alert.contact.write",
	}
	found := map[string]bool{}
	for path, ops := range spec.Paths {
		for method, op := range ops {
			perm, ok := want[op.OperationID]
			if !ok {
				continue
			}
			found[op.OperationID] = true
			if op.Permission != perm {
				t.Errorf("%s %s (%s): x-permission %q, want %q", method, path, op.OperationID, op.Permission, perm)
			}
			if !strings.HasPrefix(path, "/api/dash/v1/alerting/contact-points") && path != "/api/dash/v1/alerting/templates/preview" {
				t.Errorf("%s: path %s, want under /api/dash/v1/alerting/contact-points", op.OperationID, path)
			}
		}
	}
	for id := range want {
		if !found[id] {
			t.Errorf("operation %s is not in the spec", id)
		}
	}
}

// TestOpenAPIContactPointSchemas (#600 §3.1, T16-028, T18-020): the read settings show secret
// slots as SecretStatus and the write settings take SecretInput; the test result is closed with
// exactly its ten properties and the six content kinds; no conflict carries a submitted body.
func TestOpenAPIContactPointSchemas(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Components struct {
			Schemas map[string]map[string]any `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	s := spec.Components.Schemas
	// ref follows a property path through properties, items, a nullable oneOf and the Webhook*
	// components, and returns the $ref there.
	ref := func(schema string, path ...string) string {
		node, _ := any(s[schema]).(map[string]any)
		deref := func() {
			if alts, ok := node["oneOf"].([]any); ok && len(alts) > 0 {
				node, _ = alts[0].(map[string]any)
			}
			if r, ok := node["$ref"].(string); ok && strings.HasPrefix(r, "#/components/schemas/Webhook") {
				node, _ = any(s[strings.TrimPrefix(r, "#/components/schemas/")]).(map[string]any)
			}
		}
		for _, p := range path {
			if p == "[]" {
				node, _ = node["items"].(map[string]any)
			} else {
				props, _ := node["properties"].(map[string]any)
				node, _ = props[p].(map[string]any)
			}
			deref()
		}
		r, _ := node["$ref"].(string)
		return strings.TrimPrefix(r, "#/components/schemas/")
	}
	slots := [][]string{{"url"}, {"headers", "[]", "secretValue"}, {"auth", "password"}, {"auth", "token"}, {"signing", "secret"}}
	for _, p := range slots {
		if got := ref("WebhookSettings", p...); got != "SecretStatus" {
			t.Errorf("WebhookSettings %v = %q, want SecretStatus", p, got)
		}
		if got := ref("WebhookSettingsWrite", p...); got != "SecretInput" {
			t.Errorf("WebhookSettingsWrite %v = %q, want SecretInput", p, got)
		}
	}
	required := func(schema string) []any { r, _ := s[schema]["required"].([]any); return r }
	has := func(xs []any, x string) bool {
		for _, v := range xs {
			if v == x {
				return true
			}
		}
		return false
	}
	// Create requires url and, with signing, its secret; an update may omit both to keep them.
	if !has(required("WebhookSettingsCreate"), "url") || !has(required("WebhookSigningCreate"), "secret") {
		t.Error("create settings do not require url and signing.secret")
	}
	if has(required("WebhookSettingsWrite"), "url") || has(required("WebhookSigningWrite"), "secret") {
		t.Error("update settings require url or signing.secret; an omitted slot keeps the stored secret")
	}
	if got := ref("ContactPointCreate", "integrations", "[]"); got != "IntegrationCreate" {
		t.Errorf("ContactPointCreate integrations = %q, want IntegrationCreate", got)
	}
	tr := s["ContactPointTestResult"]
	if tr == nil {
		t.Fatal("ContactPointTestResult is missing")
	}
	if tr["additionalProperties"] != false {
		t.Error("ContactPointTestResult is not closed")
	}
	props, _ := tr["properties"].(map[string]any)
	if len(props) != 11 {
		t.Errorf("ContactPointTestResult has %d properties, want 11", len(props))
	}
	ck, _ := props["contentKind"].(map[string]any)
	if enum, _ := ck["enum"].([]any); len(enum) != 6 {
		t.Errorf("contentKind enum %v, want the six kinds", ck["enum"])
	}
	for _, name := range []string{"ContactPoint", "ContactPointWrite", "ContactPointList", "ContactPointSaveResult", "ContactPointConflict",
		"WebhookIntegrationWrite", "SlackIntegrationWrite", "EmailIntegrationWrite", "UnsupportedIntegration", "WebhookSettings", "WebhookSettingsWrite",
		"SlackSettings", "SlackSettingsWrite", "TeamsIntegrationWrite", "TeamsSettings", "TeamsSettingsWrite", "EmailSettings", "EmailSettingsWrite", "ContactPointDelivery"} {
		if s[name] == nil {
			t.Errorf("component %s is missing", name)
			continue
		}
		if s[name]["additionalProperties"] != false {
			t.Errorf("component %s is not closed", name)
		}
	}
	for name, sc := range s {
		if !strings.HasPrefix(name, "ContactPoint") {
			continue
		}
		if p, _ := sc["properties"].(map[string]any); p["submitted"] != nil {
			t.Errorf("%s has a submitted property", name)
		}
	}
}

// TestContactPointWriteBodies (#600 review r1): create takes ContactPointCreate (required secrets),
// update takes ContactPointWrite (an omitted slot keeps its secret).
func TestContactPointWriteBodies(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Paths map[string]map[string]struct {
			OperationID string `yaml:"operationId"`
			RequestBody struct {
				Content map[string]struct {
					Schema struct {
						Ref string `yaml:"$ref"`
					} `yaml:"schema"`
				} `yaml:"content"`
			} `yaml:"requestBody"`
		} `yaml:"paths"`
	}
	if err := yaml.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"createContactPoint": "#/components/schemas/ContactPointCreate", "updateContactPoint": "#/components/schemas/ContactPointWrite"}
	for _, ops := range spec.Paths {
		for _, op := range ops {
			if w, ok := want[op.OperationID]; ok {
				if got := op.RequestBody.Content["application/json"].Schema.Ref; got != w {
					t.Errorf("%s body %q, want %q", op.OperationID, got, w)
				}
				delete(want, op.OperationID)
			}
		}
	}
	if len(want) != 0 {
		t.Errorf("operations missing: %v", want)
	}
}

// TestOpenAPIIntegrationOneOf (#574, ALR-055): the integration bodies are a oneOf over the kinds,
// discriminated by kind: a URL-only webhook and a Slack integration match exactly one branch each
// on create, update and read (their settings alone are alike), as do email and an unsupported
// stored kind on read; Slack settings with webhook members match none.
func TestOpenAPIIntegrationOneOf(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var doc any
	if err := yaml.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	j, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(j))
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	const base = "https://dash.example.test/openapi.json"
	if err := c.AddResource(base, inst); err != nil {
		t.Fatal(err)
	}
	compile := func(name string) *jsonschema.Schema {
		t.Helper()
		s, err := c.Compile(base + "#/components/schemas/" + name)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		return s
	}
	ok := func(s *jsonschema.Schema, body string) bool {
		v, err := jsonschema.UnmarshalJSON(strings.NewReader(body))
		if err != nil {
			t.Fatalf("%s: %v", body, err)
		}
		return s.Validate(v) == nil
	}
	set := `{"set":true}`
	in := `{"value":"https://hooks.example.test/x"}`
	cases := []struct {
		union    string
		branches []string
		body     string
		want     string // the one branch it matches; "" none
	}{
		{"IntegrationCreate", []string{"WebhookIntegrationCreate", "SlackIntegrationCreate", "EmailIntegrationCreate"},
			`{"kind":"webhook","settings":{"url":` + in + `}}`, "WebhookIntegrationCreate"},
		{"IntegrationCreate", []string{"WebhookIntegrationCreate", "SlackIntegrationCreate", "EmailIntegrationCreate"},
			`{"kind":"slack","settings":{"url":` + in + `}}`, "SlackIntegrationCreate"},
		{"IntegrationCreate", []string{"WebhookIntegrationCreate", "SlackIntegrationCreate", "EmailIntegrationCreate"},
			`{"kind":"email","settings":{"host":"smtp.example.test","from":"a@example.test","to":["ops@example.test"]}}`, "EmailIntegrationCreate"},
		{"IntegrationWrite", []string{"WebhookIntegrationWrite", "SlackIntegrationWrite", "EmailIntegrationWrite"},
			`{"uid":"a","kind":"webhook","settings":{"url":` + set + `}}`, "WebhookIntegrationWrite"},
		{"IntegrationWrite", []string{"WebhookIntegrationWrite", "SlackIntegrationWrite", "EmailIntegrationWrite"},
			`{"uid":"a","kind":"slack","settings":{"url":` + set + `}}`, "SlackIntegrationWrite"},
		{"IntegrationWrite", []string{"WebhookIntegrationWrite", "SlackIntegrationWrite", "EmailIntegrationWrite"},
			`{"uid":"m","kind":"email","settings":{"host":"smtp.example.test","from":"a@example.test","to":["ops@example.test"],"auth":{"username":"u","password":{"keep":true}}}}`,
			"EmailIntegrationWrite"},
		{"Integration", []string{"WebhookIntegration", "SlackIntegration", "EmailIntegration", "UnsupportedIntegration"},
			`{"uid":"a","kind":"webhook","disabled":false,"settings":{"url":` + set + `}}`, "WebhookIntegration"},
		{"Integration", []string{"WebhookIntegration", "SlackIntegration", "EmailIntegration", "UnsupportedIntegration"},
			`{"uid":"a","kind":"slack","disabled":false,"settings":{"url":` + set + `}}`, "SlackIntegration"},
		{"Integration", []string{"WebhookIntegration", "SlackIntegration", "EmailIntegration", "UnsupportedIntegration"},
			`{"uid":"m","kind":"email","disabled":true,"settings":{"host":"smtp.example.test","port":587,"security":"starttls","from":"a@example.test","to":["ops@example.test"],"cc":[],"auth":{"username":"u","password":` + set + `},"tls":null}}`,
			"EmailIntegration"},
		{"Integration", []string{"WebhookIntegration", "SlackIntegration", "EmailIntegration", "UnsupportedIntegration"},
			`{"uid":"p","kind":"pager","disabled":false,"unsupported":true}`, "UnsupportedIntegration"},
		{"IntegrationCreate", []string{"WebhookIntegrationCreate", "SlackIntegrationCreate", "EmailIntegrationCreate"},
			`{"kind":"slack","settings":{"url":` + in + `,"method":"POST"}}`, ""},
		{"Integration", []string{"WebhookIntegration", "SlackIntegration", "EmailIntegration", "UnsupportedIntegration"},
			`{"uid":"a","kind":"slack","disabled":false,"settings":{"url":` + set + `,"headers":[]}}`, ""},
		{"IntegrationCreate", []string{"WebhookIntegrationCreate", "SlackIntegrationCreate", "TeamsIntegrationCreate"},
			`{"kind":"teams","settings":{"url":` + in + `}}`, "TeamsIntegrationCreate"},
		{"IntegrationCreate", []string{"WebhookIntegrationCreate", "SlackIntegrationCreate", "TeamsIntegrationCreate"},
			`{"kind":"teams","settings":{}}`, ""},
		{"IntegrationWrite", []string{"WebhookIntegrationWrite", "SlackIntegrationWrite", "TeamsIntegrationWrite"},
			`{"uid":"a","kind":"teams","settings":{"url":` + set + `}}`, "TeamsIntegrationWrite"},
		{"Integration", []string{"WebhookIntegration", "SlackIntegration", "TeamsIntegration", "UnsupportedIntegration"},
			`{"uid":"a","kind":"teams","disabled":false,"settings":{"url":` + set + `}}`, "TeamsIntegration"},
	}
	for _, tc := range cases {
		matched := []string{}
		for _, br := range tc.branches {
			if ok(compile(br), tc.body) {
				matched = append(matched, br)
			}
		}
		want := []string{}
		if tc.want != "" {
			want = []string{tc.want}
		}
		if strings.Join(matched, ",") != strings.Join(want, ",") {
			t.Errorf("%s %s: branches %v, want %v", tc.union, tc.body, matched, want)
		}
		if ok(compile(tc.union), tc.body) != (tc.want != "") {
			t.Errorf("%s %s: valid %v, want %v", tc.union, tc.body, tc.want == "", tc.want != "")
		}
	}
	tr := compile("ContactPointTestResult")
	if !ok(tr, `{"outcome":"failed","integration":"m","kind":"email","job":"01890000-0000-7000-8000-000000000001","status":550,"class":"smtp_reply"}`) {
		t.Error("ContactPointTestResult does not take class smtp_reply")
	}
	if ok(tr, `{"outcome":"failed","integration":"m","kind":"webhook","job":"01890000-0000-7000-8000-000000000001","class":"internal","host":"hook.example.test"}`) {
		t.Error("ContactPointTestResult takes a host: a stored URL is write-only (ALR-062)")
	}
	// The egress refusals (#767): one reason for every blocked address, never which address rule.
	for reason, want := range map[string]bool{"egress_mode": true, "egress_scheme": true, "egress_host": true, "egress_address": true,
		"denied_cidr": false, "cluster_cidr": false} {
		body := `{"outcome":"failed","integration":"m","kind":"webhook","job":"01890000-0000-7000-8000-000000000001","class":"internal","reason":"` +
			reason + `"}`
		if ok(tr, body) != want {
			t.Errorf("ContactPointTestResult takes reason %s: %v, want %v", reason, !want, want)
		}
	}
}

// TestHistoryPermissionDeclared (T06-023 declaration, #576 §3.2, #630 §3.3): the five state and
// history operations and the push link's redirect are GETs that declare alert.rule.read, and their
// handlers are hand-written (excluded from server generation).
func TestHistoryPermissionDeclared(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Paths map[string]map[string]struct {
			OperationID string `yaml:"operationId"`
			Permission  string `yaml:"x-permission"`
		} `yaml:"paths"`
	}
	if err := yaml.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"listAlertInstances":     "/api/dash/v1/alerting/instances",
		"getAlertInstance":       "/api/dash/v1/alerting/rules/{uid}/instances/{instance}",
		"getAlertRuleHistory":    "/api/dash/v1/alerting/rules/{uid}/history",
		"listAlertNotifications": "/api/dash/v1/alerting/rules/{uid}/notifications",
		"listJobAttempts":        "/api/dash/v1/alerting/jobs/{job}/attempts",
		// The state at a past time (#666 §3.2).
		"getAlertStateAt": "/api/dash/v1/alerting/state-at",
		// The push's compact link (#630 §3.3): a rule read.
		"openAlertLink": "/a/{uid}/{fp}/{win}",
	}
	found := map[string]bool{}
	for path, ops := range spec.Paths {
		for method, op := range ops {
			p, ok := want[op.OperationID]
			if !ok {
				continue
			}
			found[op.OperationID] = true
			if method != "get" || path != p || op.Permission != "alert.rule.read" {
				t.Errorf("%s: %s %s x-permission %q, want get %s alert.rule.read", op.OperationID, method, path, op.Permission, p)
			}
		}
	}
	gen, err := os.ReadFile("../../oapi-codegen.yaml")
	if err != nil {
		t.Fatal(err)
	}
	for id := range want {
		if !found[id] {
			t.Errorf("operation %s is not in the spec", id)
		}
		if !strings.Contains(string(gen), id) {
			t.Errorf("operation %s is not excluded from server generation", id)
		}
	}
	// The organisation's VAPID public key (#662 §3.6): a contact-point read, hand-written.
	op, ok := spec.Paths["/api/dash/v1/alerting/push/vapid-key"]["get"]
	if !ok || op.OperationID != "getPushVapidKey" || op.Permission != "alert.contact.read" {
		t.Errorf("getPushVapidKey: %+v (found %v), want get with alert.contact.read", op, ok)
	}
	if !strings.Contains(string(gen), "getPushVapidKey") {
		t.Error("operation getPushVapidKey is not excluded from server generation")
	}
}

// TestAckPermissionDeclared (T06-023 declaration, #640 §3.2): the ack and unack operations are
// POSTs that declare alert.ack, the feed's upgrade a GET that declares alert.rule.read, all three
// hand-written (excluded from server generation); the history summary documents acked and mttaMs.
func TestAckPermissionDeclared(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Paths map[string]map[string]struct {
			OperationID string `yaml:"operationId"`
			Permission  string `yaml:"x-permission"`
		} `yaml:"paths"`
		Components struct {
			Schemas map[string]struct {
				Properties map[string]any `yaml:"properties"`
			} `yaml:"schemas"`
		} `yaml:"components"`
	}
	if err := yaml.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	want := map[string][3]string{
		"ackAlertInstance":   {"post", "/api/dash/v1/alerting/rules/{uid}/instances/{instance}/ack", "alert.ack"},
		"unackAlertInstance": {"post", "/api/dash/v1/alerting/rules/{uid}/instances/{instance}/unack", "alert.ack"},
		"openAlertFeed":      {"get", "/api/dash/v1/alerting/feed", "alert.rule.read"},
	}
	found := map[string]bool{}
	for path, ops := range spec.Paths {
		for method, op := range ops {
			w, ok := want[op.OperationID]
			if !ok {
				continue
			}
			found[op.OperationID] = true
			if method != w[0] || path != w[1] || op.Permission != w[2] {
				t.Errorf("%s: %s %s x-permission %q, want %s %s %s", op.OperationID, method, path, op.Permission, w[0], w[1], w[2])
			}
		}
	}
	gen, err := os.ReadFile("../../oapi-codegen.yaml")
	if err != nil {
		t.Fatal(err)
	}
	for id := range want {
		if !found[id] {
			t.Errorf("operation %s is not in the spec", id)
		}
		if !strings.Contains(string(gen), id) {
			t.Errorf("operation %s is not excluded from server generation", id)
		}
	}
	sum := spec.Components.Schemas["AlertHistorySummary"].Properties
	for _, p := range []string{"acked", "mttaMs"} {
		if _, ok := sum[p]; !ok {
			t.Errorf("AlertHistorySummary has no %s", p)
		}
	}
}
