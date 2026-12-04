package gotmpl_test

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
)

// The total charging rule (§3.1): nothing reachable from the function tables, TmplField or the
// escapers allocates except through the Call (Alloc before allocating, or a charged writer).

// scanned are the files whose functions the lint reads: every built-in, the walkers, printf,
// the escapers, and the data model's TmplField methods and notification functions. budget.go
// (the charging primitives), the executor and the parser are outside the rule.
var scanned = []string{"builtins.go", "funcs.go", "printf.go", "walk.go", "escape.go", "value.go",
	"../notify/templates/funcs.go", "../notify/templates/data.go"}

// allocating are calls that allocate: builtins, package functions and methods.
var (
	allocBuiltins = map[string]bool{"make": true, "new": true}
	allocPkgFuncs = map[string]bool{"strings.ToUpper": true, "strings.ToLower": true, "strings.Repeat": true, "strings.ReplaceAll": true,
		"strings.Replace": true, "strings.Join": true, "strings.Split": true, "strings.Fields": true, "strings.Clone": true,
		"strings.NewReplacer": true, "fmt.Sprint": true, "fmt.Sprintf": true, "fmt.Sprintln": true, "fmt.Errorf": true,
		"strconv.Itoa": true, "strconv.FormatInt": true, "strconv.FormatFloat": true, "strconv.Quote": true,
		"url.QueryEscape": true, "url.QueryUnescape": true, "url.PathEscape": true, "regexp.Compile": true, "regexp.MustCompile": true,
		"json.Marshal": true, "time.ParseInLocation": true, "time.Parse": true, "cases.Title": true, "sort.Strings": false}
	allocMethods = map[string]bool{"Format": true, "ReplaceAllString": true, "Keys": true}
	// chargers are the calls that charge the Call before what follows them allocates.
	chargers = map[string]bool{"Alloc": true, "Value": true, "Exact": true, "Slice": true, "Strings": true, "MapOf": true, "Writer": true,
		"Str": true, "Int": true, "Int64": true, "Float": true, "Time": true, "Regexp": true, "scratchBuf": true, "chargeCase": true,
		"formatTime": true, "compile": true, "build": true, "sortedPairs": true}
)

// exempt are functions outside the rule, each with its reason.
var exempt = map[string]string{
	"Truncate":       "a helper called only after fnTruncate charged len(s)+3",
	"LensLink":       "not reachable from a table: the Go-side helper of tests and docs",
	"appendLensLink": "writes into fnLensLink's exactly charged builder",
	"Keys":           "the Map method: mapKeys charges 16·Len before it calls it, sortedPairs before its own call",
	"SortedPairs":    "the standard executor's view (differential corpus only)", "Names": "the standard executor's view",
	"Values": "the standard executor's view", "Remove": "the standard executor's view (TmplField charges its own copy)",
	"Firing": "the standard executor's view", "Resolved": "the standard executor's view", "with": "the standard executor's view",
	"Slice":    "a slice header of an existing list: fnSlice charges 24 before it calls it",
	"builtins": "the function table, built at Parse", "extended": "the function table, built at Parse",
	"funcs": "the function table, built at Parse", "Funcs": "the function table, built at Parse",
	"str":     "a conversion between string types: no allocation",
	"reserve": "the result buffer: bounded by the Output budget, charged per write",
}

func funcName(d *ast.FuncDecl) string { return d.Name.Name }

// TestBuiltinsAllocOnlyViaBudget: the lint over the scanned files, then the probes.
func TestBuiltinsAllocOnlyViaBudget(t *testing.T) {
	fset := token.NewFileSet()
	for _, f := range scanned {
		file, err := parser.ParseFile(fset, filepath.FromSlash(f), nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, decl := range file.Decls {
			fd, ok := decl.(*ast.FuncDecl)
			if !ok || fd.Body == nil {
				continue
			}
			if _, ok := exempt[funcName(fd)]; ok {
				continue
			}
			firstCharge, firstAlloc := token.NoPos, token.NoPos
			var what string
			ast.Inspect(fd.Body, func(n ast.Node) bool {
				pos, kind := allocAt(n)
				if pos.IsValid() && (!firstAlloc.IsValid() || pos < firstAlloc) {
					firstAlloc, what = pos, kind
				}
				if c, ok := n.(*ast.CallExpr); ok && isCharger(c) && (!firstCharge.IsValid() || c.Pos() < firstCharge) {
					firstCharge = c.Pos()
				}
				return true
			})
			if firstAlloc.IsValid() && (!firstCharge.IsValid() || firstCharge > firstAlloc) {
				t.Errorf("%s: %s allocates (%s) before charging the Call", fset.Position(firstAlloc), funcName(fd), what)
			}
		}
	}
	probes(t)
}

func isCharger(c *ast.CallExpr) bool {
	switch f := c.Fun.(type) {
	case *ast.Ident:
		return chargers[f.Name]
	case *ast.SelectorExpr:
		return chargers[f.Sel.Name]
	}
	return false
}

// allocAt reports an allocating expression.
func allocAt(n ast.Node) (token.Pos, string) {
	switch x := n.(type) {
	case *ast.CallExpr:
		switch f := x.Fun.(type) {
		case *ast.Ident:
			if allocBuiltins[f.Name] {
				return x.Pos(), f.Name
			}
			if f.Name == "string" && len(x.Args) == 1 {
				if _, lit := x.Args[0].(*ast.BasicLit); !lit {
					return x.Pos(), "string conversion"
				}
			}
		case *ast.SelectorExpr:
			if p, ok := f.X.(*ast.Ident); ok && allocPkgFuncs[p.Name+"."+f.Sel.Name] {
				return x.Pos(), p.Name + "." + f.Sel.Name
			}
			if allocMethods[f.Sel.Name] {
				return x.Pos(), "." + f.Sel.Name
			}
		}
	case *ast.CompositeLit:
		switch tt := x.Type.(type) {
		case *ast.ArrayType:
			if tt.Len == nil && len(x.Elts) > 0 {
				return x.Pos(), "slice literal"
			}
		case *ast.MapType:
			return x.Pos(), "map literal"
		}
	case *ast.UnaryExpr:
		if _, ok := x.X.(*ast.CompositeLit); ok && x.Op == token.AND {
			return x.Pos(), "&composite"
		}
	case *ast.BinaryExpr:
		if x.Op == token.ADD {
			_, l := x.X.(*ast.BasicLit)
			_, r := x.Y.(*ast.BasicLit)
			if l != r {
				if bl, ok := x.X.(*ast.BasicLit); ok && bl.Kind != token.STRING {
					return token.NoPos, ""
				}
				if bl, ok := x.Y.(*ast.BasicLit); ok && bl.Kind != token.STRING {
					return token.NoPos, ""
				}
				return x.Pos(), "string concatenation"
			}
		}
	}
	return token.NoPos, ""
}

// probeArgs are small valid arguments for every function of the tables.
func probeArgs() map[string][]any {
	at := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	a := &templates.Alert{Status: "firing", GeneratorURL: "https://dash.example.test/r", Fingerprint: "00000000000000a1", StartsAt: at}
	return map[string][]any{
		"not": {"x"}, "len": {[]string{"a"}}, "index": {[]string{"a", "b"}, 1}, "slice": {"abc", 1}, "eq": {"a", "a"}, "ne": {1, 2},
		"lt": {1, 2}, "le": {1, 2}, "gt": {1, 2}, "ge": {1, 2}, "print": {"a", 1}, "println": {"a"}, "printf": {"%s", "a"},
		"html": {"<a>"}, "js": {"'a'"}, "urlquery": {"a b"}, "toUpper": {"a"}, "toLower": {"A"}, "title": {"a b"},
		"trimSpace": {" a "}, "contains": {"a", "ab"}, "hasPrefix": {"a", "ab"}, "hasSuffix": {"b", "ab"}, "join": {",", []string{"a", "b"}},
		"stringSlice": {"a"}, "list": {"a"}, "append": {[]string{"a"}, "b"}, "dict": {"k", "v"}, "toJson": {[]string{"a"}},
		"safeUrl": {"https://x.test"}, "urlUnescape": {"a%20b"}, "humanizeDuration": {90}, "safeHtml": {"<b>"},
		"date": {"15:04", at}, "tz": {"Europe/London", at}, "add": {1000, 2000}, "sub": {1000, 1}, "match": {"a+", "aa"},
		"reReplaceAll": {"a", "b", "aa"}, "toDate": {"2006-01-02", "2026-01-01"}, "lensLink": {a}, "causalSentence": {&templates.Data{}},
		"truncate": {3, "abcdef"}, "chartImage": {},
	}
}

// probes runs every function with its budget's memory spent: it fails memory, or allocates
// nothing at all.
func probes(t *testing.T) {
	args := probeArgs()
	fns := append(gotmpl.Builtins(), templates.Funcs()...)
	sort.Slice(fns, func(i, j int) bool { return fns[i].Name < fns[j].Name })
	for _, f := range fns {
		if f.Forbidden || f.Fn == nil {
			continue
		}
		a, ok := args[f.Name]
		if !ok {
			t.Errorf("%s has no probe arguments", f.Name)
			continue
		}
		c := gotmpl.NewCall(context.Background(), gotmpl.Limits{})
		gotmpl.Exhaust(c)
		_, err := f.Fn(c, a)
		var be interface{ Error() string }
		if err != nil {
			be = err
		}
		if be != nil && strings.Contains(be.Error(), "memory") {
			continue
		}
		if err != nil && !errors.Is(err, err) {
			continue
		}
		allocs := testing.AllocsPerRun(20, func() {
			c := gotmpl.NewCall(context.Background(), gotmpl.Limits{})
			gotmpl.Exhaust(c)
			_, _ = f.Fn(c, a)
		})
		// NewCall itself allocates the Call: measure it alone.
		base := testing.AllocsPerRun(20, func() {
			c := gotmpl.NewCall(context.Background(), gotmpl.Limits{})
			gotmpl.Exhaust(c)
		})
		if allocs > base {
			t.Errorf("%s: %v allocations with no memory left (error %v), want a memory failure or none", f.Name, allocs-base, err)
		}
	}
}
