package gateway

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"go.yaml.in/yaml/v3"
)

// schemas are the API's, compiled when they are first asked for: reading the document takes most of the time of a small test.
var schemas struct {
	sync.Mutex
	c    *jsonschema.Compiler
	made map[string]*jsonschema.Schema
}

// apiSchema is the schema name of the API.
func apiSchema(t *testing.T, name string) *jsonschema.Schema {
	t.Helper()
	schemas.Lock()
	defer schemas.Unlock()
	if schemas.c == nil {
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
		schemas.c, schemas.made = c, map[string]*jsonschema.Schema{}
	}
	s := schemas.made[name]
	if s == nil {
		var err error
		if s, err = schemas.c.Compile("api.json#/components/schemas/" + name); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		schemas.made[name] = s
	}
	return s
}

// unit:trace-lines (schema part): every line of the fixtures is a TraceLine, from `head` to `end`, and a line of
// another form isn't one.
func TestTraceLineFixtures(t *testing.T) {
	s := apiSchema(t, "TraceLine")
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
		`{"t":"detail","at":0,"attrs":[[]],"events":[[["soon","e",[]]]],"links":[[]],"message":[""]}`,
		`{"t":"resource","at":0,"attrs":[[[0,"q",0]]]}`, `{"t":"resource","at":0,"attrs":[[[0,"s"]]]}`,
	} {
		if valid(l) == nil {
			t.Errorf("%s is taken for a line", l)
		}
	}
}

// A value of an attribute always has its type, as TraceQL tells "1" from 1: what is pressed can be put back into the
// query. A box of the map has what is usual, by which it needs a look (T23-047). Every query of a list takes filters.
func TestTraceValuesAreTyped(t *testing.T) {
	const one, half = `{"type":"int","value":"1"}`, `"count":2,"failed":0.5,"p95_ns":7`
	for _, c := range []struct {
		schema, form string // %s is a value
		none         bool   // null is one: steps without the attribute
	}{
		{"TraceTagValuesResponse", `{"values":[%s],"completeness":{"truncated":false,"warnings":[],"infos":[]}}`, false},
		{"TraceGroup", `{"values":[%s],"count":1,"failed":0,"p50_ns":1,"p95_ns":1}`, true},
		{"TraceCompareRow", `{"attribute":{"scope":"span","key":"attempt"},"value":%s,"selected":1,"others":0,"with":[],"has":"AQ=="}`, false},
		{"TraceCallNode", `{"id":0,"value":%s,"tier":0,"rate":1,` + half + `,"recorded":true}`, true},
		{"TraceCallNode", `{"id":0,"value":%s,"tier":0,"rate":1,` + half + `,"recorded":true,"usual":{` + half + `}}`, true},
		{"TraceHeldStretch", `[%s,0,5]`, true},
		{"TraceHeldMost", `{"value":%s,"share":0.5}`, true},
		{"TraceHeldBy", `{"value":%s,"ns":5}`, true},
	} {
		s := apiSchema(t, c.schema)
		for v, want := range map[string]bool{one: true, `"1"`: false, `1`: false, `{"value":"1"}`: false, `null`: c.none} {
			inst, err := jsonschema.UnmarshalJSON(strings.NewReader(strings.Replace(c.form, "%s", v, 1)))
			if err != nil {
				t.Fatal(err)
			}
			if err := s.Validate(inst); (err == nil) != want {
				t.Errorf("%s with the value %s: %v", c.schema, v, err)
			}
		}
	}
	for _, n := range []string{"TraceqlRange", "TraceSplits", "TraceGroups", "TraceCompare", "TraceHeldRange", "TraceCalls"} {
		if apiSchema(t, n+"Request").Properties["filters"] == nil {
			t.Errorf("%s takes no filters", n)
		}
	}
	event, err := jsonschema.UnmarshalJSON(strings.NewReader(`[null,"never",[]]`))
	if err != nil {
		t.Fatal(err)
	}
	if err := apiSchema(t, "TraceEvent").Validate(event); err != nil {
		t.Errorf("an event without a time: %v", err)
	}
}

// The bodies of traces stand in the API before their routes do (ADR-0099, ADR-0101): each compiles by itself.
func TestTraceSchemas(t *testing.T) {
	for _, n := range []string{"TraceqlRange", "TraceSplits", "TraceGroups", "TraceCompare", "TraceHeld", "TraceHeldRange", "TraceCalls"} {
		for _, part := range []string{"Request", "Response"} {
			apiSchema(t, n+part)
		}
	}
	apiSchema(t, "TraceTagsResponse")
	apiSchema(t, "TraceTagValuesResponse")
}
