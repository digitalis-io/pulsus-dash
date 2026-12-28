package main

import (
	"os"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

const pathsHead = "openapi: 3.1.0\npaths:\n"

// every makes a document with all operations of forPages, so that only what a test adds can be wrong.
func every(extra string) []byte {
	var b strings.Builder
	b.WriteString(pathsHead)
	for _, id := range forPages {
		b.WriteString("  /api/dash/v1/me/" + id + ":\n    get: { operationId: " + id + ", summary: S, x-access: session }\n")
	}
	return []byte(b.String() + extra)
}

func TestGenerate(t *testing.T) {
	out, err := generate(every(`  /api/dash/v1/boards/{uid}:
    delete: { operationId: gone, summary: Delete it, x-permission: board.write }
    get: { operationId: read, summary: Read it, x-permission: board.read }
  /api/dash/v1/users:
    get: { operationId: people, summary: People, x-permission: user.manage }
  /api/dash/v1/me/x:
    get: { operationId: mine, summary: Mine, x-access: session, x-token: user }
    put: { operationId: star, summary: Star, x-access: session, x-token: none }
  /auth/x:
    get: { operationId: open, summary: Open, x-access: public }
  /api/dash/v1/alerting/rules/x:
    post: { operationId: either, summary: Either, x-permission: alert.rule.write, x-permission-any: [alert.rule.write, alert.ack] }
  /api/dash/v1/alerting/preview:
    post: { operationId: both, summary: Both, x-permission: 'alert.rule.read, alert.contact.read' }
`))
	if err != nil {
		t.Fatal(err)
	}
	s := string(out)
	if !strings.Contains(s, "| People | admin | **no** |") {
		t.Error("user.manage isn't closed to tokens on the page")
	}
	last := -1
	for _, w := range []string{
		"| Open | public | not needed |", // sign-in comes first
		"## Boards and folders\n\n| Operation | Request | What it does | Role | Token |\n|---|---|---|---|---|\n| [read](../../api/openapi.yaml#L",
		"`GET /api/dash/v1/boards/{uid}` | Read it | viewer | yes |",
		"`DELETE /api/dash/v1/boards/{uid}` | Delete it | editor | yes |",
		"| Mine | any | a person's |", "| Star | any | **no** |",
		"## Alert rules\n", "| Either | responder | yes |",
		"## Contact points and routing\n", "| Both | editor | yes |",
		"## For the web pages\n", "[postCspReport]",
	} {
		at := strings.Index(s, w)
		if at <= last {
			t.Errorf("%q is missing or in the wrong place:\n%s", w, s)
		}
		last = at
	}
}

func TestGenerateRefuses(t *testing.T) {
	for name, c := range map[string]struct{ extra, want string }{
		"no summary":  {"  /healthz:\n    get: { operationId: a, x-access: public }\n", "GET /healthz: has no summary"},
		"a bar":       {"  /healthz:\n    get: { operationId: a, summary: 'a|b', x-access: public }\n", "doesn't fit a table"},
		"no area":     {"  /other:\n    get: { operationId: a, summary: S, x-access: public }\n", "GET /other: belongs to no area"},
		"no such one": {"  /healthz:\n    get: { operationId: a, summary: S, x-permission: nope }\n", `no role holds the permission "nope"`},
	} {
		if _, err := generate(every(c.extra)); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v, want %q", name, err, c.want)
		}
	}
	if _, err := generate([]byte(pathsHead + "  /healthz:\n    get: { operationId: a, summary: S, x-access: public }\n")); err == nil ||
		!strings.Contains(err.Error(), "forPages names postCspReport") {
		t.Errorf("a name that is no operation: %v", err)
	}
}

// The committed page is the one of the committed document (also in make api-gen-check).
func TestReferenceIsUpToDate(t *testing.T) {
	spec, err := os.ReadFile("../../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	page, err := os.ReadFile("../../../../docs/api/reference.md")
	if err != nil {
		t.Fatal(err)
	}
	want, err := generate(spec)
	if err != nil {
		t.Fatal(err)
	}
	if string(page) != string(want) {
		t.Error("docs/api/reference.md is stale: run make api-gen")
	}
}

// An unquoted text ends at " #", and in braces at a comma: what follows is a comment, or members without a value.
func cutTexts(n *yaml.Node) []int {
	var lines []int
	if n.Kind == yaml.MappingNode {
		for i := 0; i+1 < len(n.Content); i += 2 {
			k, v := n.Content[i], n.Content[i+1]
			if v.Kind == yaml.ScalarNode && v.Tag == "!!null" && v.Value == "" || k.Value == "description" && v.Style == 0 && v.LineComment != "" {
				lines = append(lines, k.Line)
			}
		}
	}
	for _, c := range n.Content {
		lines = append(lines, cutTexts(c)...)
	}
	return lines
}

func TestTextsAreWhole(t *testing.T) {
	for spec, want := range map[string]int{
		"a: { description: One, two and three }":  1,
		"a:\n  description: The rules (plan #12)": 1,
		"a: { description: 'One, two' }":          0,
		"a:\n  description: 'The rules (#12)'":    0,
	} {
		var n yaml.Node
		if err := yaml.Unmarshal([]byte(spec), &n); err != nil || len(cutTexts(&n)) != want {
			t.Errorf("%q: %v %v, want %d", spec, cutTexts(&n), err, want)
		}
	}
	b, err := os.ReadFile("../../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var doc yaml.Node
	if err := yaml.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	if lines := cutTexts(&doc); len(lines) > 0 {
		t.Errorf("api/openapi.yaml: texts at the lines %v are cut off at a comma or a #: put them in quotes", lines)
	}
}
