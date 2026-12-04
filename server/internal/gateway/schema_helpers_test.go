package gateway

import (
	"bytes"
	"encoding/json"
	"os"
	"sync"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"go.yaml.in/yaml/v3"
)

// The OpenAPI document's component schemas compiled as JSON Schema 2020-12 (OpenAPI 3.1), for the
// wire-type tests.

const specTestURL = "https://dash.example.test/openapi.json"

var (
	specOnce sync.Once
	specComp *jsonschema.Compiler
	specErr  error
	specMu   sync.Mutex
)

// componentSchema compiles #/components/schemas/<name>.
func componentSchema(t *testing.T, name string) *jsonschema.Schema {
	t.Helper()
	specOnce.Do(func() {
		b, err := os.ReadFile("../../../api/openapi.yaml")
		if err != nil {
			specErr = err
			return
		}
		var doc any
		if err := yaml.Unmarshal(b, &doc); err != nil {
			specErr = err
			return
		}
		j, err := json.Marshal(doc)
		if err != nil {
			specErr = err
			return
		}
		inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(j))
		if err != nil {
			specErr = err
			return
		}
		specComp = jsonschema.NewCompiler()
		specComp.DefaultDraft(jsonschema.Draft2020)
		specErr = specComp.AddResource(specTestURL, inst)
	})
	if specErr != nil {
		t.Fatalf("openapi.yaml: %v", specErr)
	}
	specMu.Lock()
	defer specMu.Unlock()
	s, err := specComp.Compile(specTestURL + "#/components/schemas/" + name)
	if err != nil {
		t.Fatalf("schema %s: %v", name, err)
	}
	return s
}

// validAgainst checks raw JSON against a component schema.
func validAgainst(t *testing.T, name string, raw []byte) {
	t.Helper()
	v, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	if err := componentSchema(t, name).Validate(v); err != nil {
		t.Errorf("%s does not validate %s: %v", name, raw, err)
	}
}
