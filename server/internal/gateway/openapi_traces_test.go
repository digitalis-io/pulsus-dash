package gateway

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"go.yaml.in/yaml/v3"
)

// traceSchema compiles the schema name of the API.
func traceSchema(t *testing.T, name string) *jsonschema.Schema {
	t.Helper()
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
	if err := c.AddResource("api.json", inst); err != nil {
		t.Fatal(err)
	}
	s, err := c.Compile("api.json#/components/schemas/" + name)
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return s
}

// unit:trace-lines (schema part): every line of the fixtures is a TraceLine, from `head` to `end`, and a line of
// another form isn't one.
func TestTraceLineFixtures(t *testing.T) {
	s := traceSchema(t, "TraceLine")
	files, _ := filepath.Glob("../../../wire/fixtures/trace-lines/*.ndjson")
	if len(files) < 3 {
		t.Fatalf("%d fixtures", len(files))
	}
	valid := func(line string) error {
		v, err := jsonschema.UnmarshalJSON(strings.NewReader(line))
		if err != nil {
			t.Fatal(err)
		}
		return s.Validate(v)
	}
	for _, f := range files {
		b, err := os.ReadFile(f) //nolint:gosec // a fixture
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(b)), "\n")
		for i, l := range lines {
			if err := valid(l); err != nil {
				t.Errorf("%s line %d: %v", f, i+1, err)
			}
		}
		if !strings.Contains(lines[0], `"t":"head"`) || !strings.Contains(lines[len(lines)-1], `"t":"end"`) {
			t.Errorf("%s has no beginning or no end", f)
		}
	}
	for _, l := range []string{
		`{"t":"texts","at":0}`, `{"t":"nothing"}`, `{"t":"texts","at":0,"v":[],"more":1}`,
		`{"t":"resource","at":0,"attrs":[[[0,"q",0]]]}`, `{"t":"resource","at":0,"attrs":[[[0,"s"]]]}`,
	} {
		if valid(l) == nil {
			t.Errorf("%s is taken for a line", l)
		}
	}
}

// The bodies of traces stand in the API before their routes do (ADR-0099, ADR-0101): each compiles by itself.
func TestTraceSchemas(t *testing.T) {
	for _, n := range []string{"TraceqlRange", "TraceSplits", "TraceGroups", "TraceCompare", "TraceHeld", "TraceHeldRange", "TraceCalls"} {
		for _, part := range []string{"Request", "Response"} {
			traceSchema(t, n+part)
		}
	}
	traceSchema(t, "TraceTagsResponse")
	traceSchema(t, "TraceTagValuesResponse")
}
