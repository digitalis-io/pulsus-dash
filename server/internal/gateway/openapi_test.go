package gateway

import (
	"os"
	"strings"
	"testing"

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
		"postLogqlRange": false, "postLogqlVolume": false, "getLogsLabels": false, "getLogsLabelValues": false, "getLogsSeries": false}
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

// unit:rule-permission-declared (T06-023 declaration): the nine alert rule operations declare
// their x-permission (plan #524 §3.6).
func TestRulePermissionDeclared(t *testing.T) {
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
		"listAlertRules": "alert.rule.read", "createAlertRule": "alert.rule.write", "getAlertRule": "alert.rule.read",
		"updateAlertRule": "alert.rule.write", "deleteAlertRule": "alert.rule.write",
		"listAlertRuleVersions": "alert.rule.read", "getAlertRuleVersion": "alert.rule.read",
		"pauseAlertRule": "alert.rule.write", "resumeAlertRule": "alert.rule.write",
		"previewAlertRule": "alert.rule.write",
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
			if !strings.HasPrefix(path, "/api/dash/v1/alerting/rules") {
				t.Errorf("%s: path %s, want under /api/dash/v1/alerting/rules", op.OperationID, path)
			}
		}
	}
	for id := range want {
		if !found[id] {
			t.Errorf("operation %s is not in the spec", id)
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
	if len(props) != 10 {
		t.Errorf("ContactPointTestResult has %d properties, want 10", len(props))
	}
	ck, _ := props["contentKind"].(map[string]any)
	if enum, _ := ck["enum"].([]any); len(enum) != 6 {
		t.Errorf("contentKind enum %v, want the six kinds", ck["enum"])
	}
	for _, name := range []string{"ContactPoint", "ContactPointWrite", "ContactPointList", "ContactPointSaveResult", "ContactPointConflict",
		"IntegrationWrite", "WebhookSettings", "WebhookSettingsWrite", "ContactPointDelivery"} {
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
