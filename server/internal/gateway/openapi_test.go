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

// unit:rule-permission-declared (T06-023 declaration): the seven alert rule operations declare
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
		AdditionalProperties *bool                     `yaml:"additionalProperties"`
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
	if st.AdditionalProperties == nil || *st.AdditionalProperties {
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
		if ap := s[name].AdditionalProperties; ap == nil || *ap {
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
