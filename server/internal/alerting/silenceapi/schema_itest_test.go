//go:build itest

package silenceapi_test

import (
	"bytes"
	"encoding/json"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"go.yaml.in/yaml/v3"
)

// Every answer of the silence routes, and every body that they take, is held against api/openapi.yaml (env.send).

const specURL = "https://pulsus.invalid/openapi.json"

var openapi = struct {
	sync.Mutex
	c    *jsonschema.Compiler
	seen map[string]*jsonschema.Schema
}{seen: map[string]*jsonschema.Schema{}}

func schemaAt(t *testing.T, path ...string) *jsonschema.Schema {
	t.Helper()
	openapi.Lock()
	defer openapi.Unlock()
	if openapi.c == nil {
		b, err := os.ReadFile("../../../../api/openapi.yaml")
		if err != nil {
			t.Fatal(err)
		}
		var doc any
		if err := yaml.Unmarshal(b, &doc); err != nil {
			t.Fatal(err)
		}
		if b, err = json.Marshal(doc); err != nil {
			t.Fatal(err)
		}
		inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
		if err != nil {
			t.Fatal(err)
		}
		c := jsonschema.NewCompiler()
		c.DefaultDraft(jsonschema.Draft2020)
		if err := c.AddResource(specURL, inst); err != nil {
			t.Fatal(err)
		}
		openapi.c = c
	}
	ptr := "#"
	for _, p := range path {
		ptr += "/" + strings.NewReplacer("~", "~0", "/", "~1").Replace(p)
	}
	if s, ok := openapi.seen[ptr]; ok {
		return s
	}
	s, err := openapi.c.Compile(specURL + ptr)
	if err != nil {
		t.Errorf("%s isn't described: %v", ptr, err)
		return nil
	}
	openapi.seen[ptr] = s
	return s
}

// conforms holds an exchange with a silence route against its description.
func conforms(t *testing.T, method, path, sent string, status int, answer []byte) {
	t.Helper()
	path, _, _ = strings.Cut(path, "?")
	rest, ok := strings.CutPrefix(path, route)
	if !ok {
		return
	}
	tmpl := route + rest
	if parts := strings.Split(strings.TrimPrefix(rest, "/"), "/"); rest != "" && rest != "/labels" && rest != "/preview" {
		parts[0] = "{uid}"
		tmpl = route + "/" + strings.Join(parts, "/")
	}
	method = strings.ToLower(method)
	check := func(what string, b []byte, at ...string) {
		s := schemaAt(t, append([]string{"paths", tmpl, method}, append(at, "content", "application/json", "schema")...)...)
		inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(b))
		if s == nil || err != nil {
			t.Errorf("%s %s: %s: %v", method, path, what, err)
			return
		}
		if err := s.Validate(inst); err != nil {
			t.Errorf("%s %s: %s isn't as described: %v\n%s", method, path, what, err, b)
		}
	}
	check("the answer "+strconv.Itoa(status), answer, "responses", strconv.Itoa(status))
	if sent != "" && status < 300 {
		check("the body", []byte(sent), "requestBody")
	}
}
