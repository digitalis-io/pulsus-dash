package ruleyaml

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The import's strict YAML reader (#682 §3.1, T11 §4.9). TestParseFixtures is part of
// unit:rule-yaml-canonical: every canonical document reads back to its spec, losslessly.

func TestParseFixtures(t *testing.T) {
	for _, c := range loadCases(t) {
		t.Run(c.Name, func(t *testing.T) {
			docs, err := ParseStream([]byte(c.YAML), 500)
			if err != nil {
				t.Fatal(err)
			}
			if len(docs) != 1 {
				t.Fatalf("%d documents, want 1", len(docs))
			}
			d := docs[0]
			if len(d.Errors) > 0 || d.UID != c.UID || d.Folder != c.Folder || d.Index != 0 || d.Line != 1 {
				t.Fatalf("parsed %+v, want uid %s folder %s, no errors", d, c.UID, c.Folder)
			}
			got := canonical(t, d.Spec)
			if want := canonical(t, c.Spec); !bytes.Equal(got, want) {
				t.Errorf("spec:\n%s\nwant:\n%s", got, want)
			}
			back, err := Document(Doc{UID: d.UID, Folder: d.Folder, Spec: got})
			if err != nil {
				t.Fatal(err)
			}
			if string(back) != c.YAML {
				t.Errorf("document of the parsed spec:\n%s\nwant:\n%s", back, c.YAML)
			}
		})
	}
}

// doc is a valid envelope around spec (the lines under "spec:", indented 2).
func doc(spec string) string {
	return "---\napiVersion: \"dash.pulsus.io/v1\"\nkind: \"AlertRule\"\nmetadata:\n  uid: \"r-1\"\n  folder: \"root\"\nspec:\n" + spec
}

func issues(d Parsed) []string {
	out := make([]string, 0, len(d.Errors))
	for _, e := range d.Errors {
		out = append(out, e.Pointer+" "+e.Key)
	}
	return out
}

func TestParseStrict(t *testing.T) {
	// Plain scalars a YAML 1.1 reader would turn into numbers or booleans stay what they read as
	// under the import's rules: a duration string, an integer, a string.
	docs, err := ParseStream([]byte(doc("  for: 5m\n  condition:\n    value: 10\n  labels:\n    sw: on\n")), 500)
	if err != nil || len(docs) != 1 || len(docs[0].Errors) != 0 {
		t.Fatalf("plain scalars: %+v %v", docs, err)
	}
	if got := string(docs[0].Spec); got != `{"for":"5m","condition":{"value":10},"labels":{"sw":"on"}}` {
		t.Errorf("plain scalars read as %s", got)
	}

	deep := "x"
	ptr := "/spec/a"
	for i := 0; i < 63; i++ {
		deep = "[" + deep + "]"
	}
	for i := 0; i < 62; i++ {
		ptr += "/0"
	}
	cases := []struct {
		name, in, want string
	}{
		{"anchor", doc("  title: &a \"x\"\n"), "/spec/title import.yaml.anchor"},
		{"merge", doc("  labels:\n    <<: {a: \"1\"}\n"), "/spec/labels/<< import.yaml.merge"},
		{"str tag", doc("  title: !!str x\n"), "/spec/title import.yaml.tag"},
		{"local tag", doc("  title: !foo x\n"), "/spec/title import.yaml.tag"},
		{"duplicate key", doc("  title: \"a\"\n  title: \"b\"\n"), "/spec/title import.yaml.duplicateKey"},
		{"plus", doc("  value: +1\n"), "/spec/value import.yaml.number"},
		{"leading dot", doc("  value: .5\n"), "/spec/value import.yaml.number"},
		{"hex", doc("  value: 0x1F\n"), "/spec/value import.yaml.number"},
		{"inf", doc("  value: .inf\n"), "/spec/value import.yaml.number"},
		{"depth 65", doc("  a: " + deep + "\n"), ptr + " import.yaml.tooDeep"},
		{"complex key", doc("  ? [a]\n  : 1\n"), "/spec import.yaml.key"},
		{"sequence root", "---\n- a\n", " import.document.notMapping"},
		{"extra key", doc("  title: \"x\"\nextra: 1\n"), "/extra import.document.unknownKey"},
		{"kind", strings.Replace(doc("  title: \"x\"\n"), `kind: "AlertRule"`, `kind: "Board"`, 1), "/kind import.document.kind"},
		{"apiVersion", strings.Replace(doc("  title: \"x\"\n"), `"dash.pulsus.io/v1"`, `"v2"`, 1), "/apiVersion import.document.apiVersion"},
		{"no metadata", "---\napiVersion: \"dash.pulsus.io/v1\"\nkind: \"AlertRule\"\nspec:\n  title: \"x\"\n", "/metadata import.document.required"},
		{"spec type", "---\napiVersion: \"dash.pulsus.io/v1\"\nkind: \"AlertRule\"\nmetadata:\n  uid: \"r-1\"\n  folder: \"root\"\nspec: \"x\"\n", "/spec import.document.type"},
		{"bad uid", strings.Replace(doc("  title: \"x\"\n"), `uid: "r-1"`, `uid: "Bad_Uid"`, 1), "/metadata/uid import.metadata.uid.invalid"},
		{"bad folder", strings.Replace(doc("  title: \"x\"\n"), `folder: "root"`, `folder: ""`, 1), "/metadata/folder import.metadata.folder.invalid"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			docs, err := ParseStream([]byte(c.in), 500)
			if err != nil {
				t.Fatalf("%v", err)
			}
			if len(docs) != 1 {
				t.Fatalf("%d documents, want 1", len(docs))
			}
			if got := issues(docs[0]); len(got) != 1 || got[0] != c.want {
				t.Errorf("errors %q, want [%s]", got, c.want)
			}
			if docs[0].Spec != nil {
				t.Errorf("spec %s kept beside errors", docs[0].Spec)
			}
		})
	}

	// An alias names an anchor: both are refused, the alias at its own pointer.
	docs, err = ParseStream([]byte(doc("  title: &a \"x\"\n  description: *a\n")), 500)
	if err != nil || len(docs) != 1 {
		t.Fatalf("alias: %+v %v", docs, err)
	}
	if got := issues(docs[0]); len(got) != 2 || got[1] != "/spec/description import.yaml.alias" {
		t.Errorf("alias: errors %q, want the anchor then /spec/description import.yaml.alias", got)
	}
	// An invalid uid or folder is never kept.
	docs, _ = ParseStream([]byte(strings.Replace(doc("  title: \"x\"\n"), `uid: "r-1"`, `uid: "Bad_Uid"`, 1)), 500)
	if len(docs) != 1 || docs[0].UID != "" || docs[0].Folder != "root" {
		t.Errorf("bad uid kept: %+v", docs)
	}
	// At most 50 errors per document.
	var many strings.Builder
	for i := range 60 {
		fmt.Fprintf(&many, "  k%d: !!str x\n", i)
	}
	docs, _ = ParseStream([]byte(doc(many.String())), 500)
	if len(docs) != 1 || len(docs[0].Errors) != 50 {
		t.Errorf("60 refusals: %+v, want one document with 50 errors", docs)
	}
}

func TestParseStreamShape(t *testing.T) {
	// Document 2 (index 1) is not YAML at line 9 of the stream.
	bad := doc("  title: \"a\"\n") + "---\napiVersion: \"dash.pulsus.io/v1\"\nkind: \"AlertRule\"\nmetadata:\n  uid: \"x\" y: 1\n"
	_, err := ParseStream([]byte(bad), 500)
	var se *core.ImportSyntaxError
	if !errors.As(err, &se) || se.Document != 1 || se.Line != 13 {
		t.Errorf("syntax: %#v, want document 1 line 13", err)
	}
	bad = "---\nkind: \"AlertRule\"\n---\napiVersion: \"v\"\nkind: \"x\"\nmetadata:\n  a: 1\nspec:\n  title: \"x\" y: 1\n"
	_, err = ParseStream([]byte(bad), 500)
	if !errors.As(err, &se) || se.Document != 1 || se.Line != 9 {
		t.Errorf("syntax: %#v, want document 1 line 9", err)
	}

	var many strings.Builder
	for range 501 {
		many.WriteString(doc("  title: \"x\"\n"))
	}
	_, err = ParseStream([]byte(many.String()), 500)
	var tm *core.ImportTooManyError
	if !errors.As(err, &tm) || tm.Count != 501 {
		t.Errorf("501 documents: %#v, want ImportTooManyError{501}", err)
	}

	docs, err := ParseStream([]byte("---\n---\n"+doc("  title: \"x\"\n")), 500)
	if err != nil || len(docs) != 1 || docs[0].Index != 0 || docs[0].Line != 3 || docs[0].UID != "r-1" {
		t.Fatalf("empty documents: %+v %v, want one document, index 0, line 3", docs, err)
	}
	var sp map[string]any
	if err := json.Unmarshal(docs[0].Spec, &sp); err != nil || sp["title"] != "x" {
		t.Errorf("spec %s", docs[0].Spec)
	}
	if docs, err := ParseStream(nil, 500); err != nil || len(docs) != 0 {
		t.Errorf("empty body: %+v %v", docs, err)
	}
}
