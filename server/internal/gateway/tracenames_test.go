package gateway

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// ci:no-built-in-names, the server's half (SRF-085, T06-031): the code that reads and answers traces has no
// attribute built in. The groups of names are those of client/eslint/built-in-names.ts.
func TestNoBuiltInNames(t *testing.T) {
	src, err := os.ReadFile("../../../client/eslint/built-in-names.ts")
	if err != nil {
		t.Fatal(err)
	}
	groups := regexp.MustCompile(`const GROUPS =\s*'([a-z0-9_|]+)'`).FindSubmatch(src)
	if groups == nil {
		t.Fatal("the names are not in client/eslint/built-in-names.ts")
	}
	const before, scope = `(^|[^\w./-])`, `(resource|span|event|scope|link)?\.`
	group := `(` + string(groups[1]) + `)\.`
	name := regexp.MustCompile(before + `(` + scope + `)?` + group + `[a-z_]|` + before + scope + group + `$|^` + group + `$|\b(service_name|serviceName|rootServiceName)\b`)
	find := func(file string, code any) []string {
		f, err := parser.ParseFile(token.NewFileSet(), file, code, parser.SkipObjectResolution)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		ast.Inspect(f, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.ImportSpec:
				return false
			case *ast.BasicLit:
				if s, err := strconv.Unquote(n.Value); n.Kind == token.STRING && err == nil && name.MatchString(s) {
					out = append(out, s)
				}
			}
			return true
		})
		return out
	}
	sample := "package x\nimport _ \"net/http.x\"\nvar a = []string{\"service.name\", `{ .http.route = 1 }`, \"span.\" + \"k8s.\", \"name\", \"trace:duration\"}"
	if got := find("sample.go", sample); len(got) != 3 {
		t.Fatalf("found %q in the sample", got)
	}
	for _, glob := range []string{"trace*.go", "../pulsusdb/trace*.go", "../pulsusdb/traces/*.go", "../tracefacts/*.go"} {
		files, _ := filepath.Glob(glob)
		for _, f := range files {
			if strings.HasSuffix(f, "_test.go") {
				continue
			}
			for _, s := range find(f, nil) {
				t.Errorf("%s: no attribute is built in: %q", f, s)
			}
		}
	}
}
