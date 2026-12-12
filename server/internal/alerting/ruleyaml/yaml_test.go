package ruleyaml

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

// unit:rule-yaml-canonical (#672 §5): the Go half; client/src/alerts/ruleYaml.test.ts is the TS
// half over the same cases.

type yamlCase struct {
	Name   string          `json:"name"`
	UID    string          `json:"uid"`
	Folder string          `json:"folder"`
	Spec   json.RawMessage `json:"spec"`
	YAML   string          `json:"yaml"`
}

func loadCases(t *testing.T) []yamlCase {
	t.Helper()
	b, err := os.ReadFile("../../../../wire/fixtures/alert-rule-yaml/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cs []yamlCase
	if err := json.Unmarshal(b, &cs); err != nil {
		t.Fatal(err)
	}
	if len(cs) != 5 {
		t.Fatalf("%d cases, want 5", len(cs))
	}
	return cs
}

// canonical is the case's spec in canonical JSON (keys sorted, numbers as written).
func canonical(t *testing.T, raw []byte) []byte {
	t.Helper()
	c, err := spec.Canonical(raw)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestDocumentFixtures(t *testing.T) {
	for _, c := range loadCases(t) {
		t.Run(c.Name, func(t *testing.T) {
			got, err := Document(Doc{UID: c.UID, Folder: c.Folder, Spec: canonical(t, c.Spec)})
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != c.YAML {
				t.Errorf("document:\n%s\nwant:\n%s", got, c.YAML)
			}
		})
	}
}

func TestDocumentReadsBack(t *testing.T) {
	for _, c := range loadCases(t) {
		t.Run(c.Name, func(t *testing.T) {
			want := canonical(t, c.Spec)
			out, err := Document(Doc{UID: c.UID, Folder: c.Folder, Spec: want})
			if err != nil {
				t.Fatal(err)
			}
			var doc struct {
				APIVersion string            `yaml:"apiVersion"`
				Kind       string            `yaml:"kind"`
				Metadata   map[string]string `yaml:"metadata"`
				Spec       map[string]any    `yaml:"spec"`
			}
			if err := yaml.Unmarshal(out, &doc); err != nil {
				t.Fatalf("decode %q: %v", out, err)
			}
			if doc.APIVersion != APIVersion || doc.Kind != "AlertRule" {
				t.Errorf("envelope %q %q", doc.APIVersion, doc.Kind)
			}
			if len(doc.Metadata) != 2 || doc.Metadata["uid"] != c.UID || doc.Metadata["folder"] != c.Folder {
				t.Errorf("metadata %v, want {uid: %s, folder: %s}", doc.Metadata, c.UID, c.Folder)
			}
			back, err := json.Marshal(doc.Spec)
			if err != nil {
				t.Fatal(err)
			}
			if got := canonical(t, back); !bytes.Equal(got, want) {
				t.Errorf("read back:\n%s\nwant:\n%s", got, want)
			}
		})
	}
}

func TestStreamOrder(t *testing.T) {
	cs := loadCases(t)
	sp := canonical(t, cs[0].Spec)
	docs := []Doc{{UID: "b", Folder: "root", Spec: sp}, {UID: "a-1", Folder: "root", Spec: sp}, {UID: "a", Folder: "root", Spec: sp}}
	got, err := Stream(docs)
	if err != nil {
		t.Fatal(err)
	}
	var want []byte
	for _, uid := range []string{"a", "a-1", "b"} {
		d, err := Document(Doc{UID: uid, Folder: "root", Spec: sp})
		if err != nil {
			t.Fatal(err)
		}
		want = append(want, d...)
	}
	if len(want) == 0 || !bytes.Equal(got, want) {
		t.Errorf("stream:\n%s\nwant:\n%s", got, want)
	}
	if !bytes.HasPrefix(got, []byte("---\n")) {
		t.Errorf("stream does not start with ---")
	}
	if n := strings.Count("\n"+string(got), "\n---\n"); n != 3 {
		t.Errorf("%d document starts, want 3", n)
	}
	empty, err := Stream(nil)
	if err != nil || len(empty) != 0 {
		t.Errorf("Stream(nil) = %q, %v; want empty", empty, err)
	}
}

func TestDocumentRefusesNull(t *testing.T) {
	for _, sp := range []string{`{"title":null}`, `null`, `[]`, `"x"`, `{"a":[1,null]}`} {
		if out, err := Document(Doc{UID: "x", Folder: "root", Spec: []byte(sp)}); err == nil {
			t.Errorf("%s: %q, want an error", sp, out)
		}
	}
}
