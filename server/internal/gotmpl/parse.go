package gotmpl

import (
	"fmt"
	"maps"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"text/template/parse"
)

// Func is one function templates may name. A Forbidden function parses (so the editor can say
// why) and makes Parse fail: it never runs.
type Func struct {
	Name      string
	Fn        func(c *Call, args []any) (any, error)
	Forbidden bool
}

// Set is an immutable set of parsed templates and their functions; safe for concurrent use.
type Set struct {
	trees map[string]*parse.Tree
	funcs map[string]*Func
	names map[string]any // the parser's function names
}

// Parse parses every source (name → text) with the built-ins and funcs. A syntax error is
// *Error parse; a forbidden function, a printf outside the narrowed form, a complex constant or
// a template defined twice is *Error forbidden.
func Parse(sources map[string]string, funcs []Func) (*Set, error) {
	s := &Set{trees: map[string]*parse.Tree{}, funcs: map[string]*Func{}, names: map[string]any{}}
	for _, list := range [][]Func{builtins(), funcs} {
		for i := range list {
			f := list[i]
			if _, dup := s.funcs[f.Name]; dup {
				return nil, fmt.Errorf("gotmpl: function %q defined twice", f.Name)
			}
			s.funcs[f.Name] = &f
			s.names[f.Name] = true
		}
	}
	names := make([]string, 0, len(sources))
	for n := range sources {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		if err := s.add(n, sources[n]); err != nil {
			return nil, err
		}
	}
	return s, nil
}

// With returns a new set with one more source; s is unchanged.
func (s *Set) With(name, src string) (*Set, error) {
	out := &Set{trees: maps.Clone(s.trees), funcs: s.funcs, names: s.names}
	if err := out.add(name, src); err != nil {
		return nil, err
	}
	return out, nil
}

// Has reports whether name is a template of the set.
func (s *Set) Has(name string) bool {
	_, ok := s.trees[name]
	return ok
}

// parseErr is the parser's message: "template: NAME:LINE: …".
var parseErr = regexp.MustCompile(`^template: (.*?):(\d+): `)

// parse parses one source with the set's function names: its trees by name, or *Error parse.
func (s *Set) parse(name, src string) (map[string]*parse.Tree, error) {
	trees, err := parse.Parse(name, src, "", "", s.names)
	if err != nil {
		e := &Error{Code: CodeParse}
		if m := parseErr.FindStringSubmatch(err.Error()); m != nil {
			e.Loc = m[1] + ":" + m[2]
			if line, _ := strconv.Atoi(m[2]); line >= 1 {
				lines := strings.Split(src, "\n")
				if line <= len(lines) {
					e.Context = clip(lines[line-1], maxContext)
				}
			}
		}
		return nil, e
	}
	return trees, nil
}

func (s *Set) add(name, src string) error {
	trees, err := s.parse(name, src)
	if err != nil {
		return err
	}
	tnames := make([]string, 0, len(trees))
	for n := range trees {
		tnames = append(tnames, n)
	}
	sort.Strings(tnames)
	for _, n := range tnames {
		t := trees[n]
		if old, ok := s.trees[n]; ok && !parse.IsEmptyTree(old.Root) && !parse.IsEmptyTree(t.Root) {
			return &Error{Code: CodeForbidden, Loc: n}
		}
		if err := s.check(t); err != nil {
			return err
		}
	}
	for _, n := range tnames {
		t := trees[n]
		if old, ok := s.trees[n]; ok && parse.IsEmptyTree(t.Root) && !parse.IsEmptyTree(old.Root) {
			continue
		}
		s.trees[n] = t
	}
	return nil
}

// check refuses the forbidden forms of a tree.
func (s *Set) check(t *parse.Tree) error {
	var bad parse.Node
	var visit func(n parse.Node)
	visit = func(n parse.Node) {
		if bad != nil || n == nil {
			return
		}
		switch n := n.(type) {
		case *parse.ListNode:
			if n == nil {
				return
			}
			for _, x := range n.Nodes {
				visit(x)
			}
		case *parse.ActionNode:
			visit(n.Pipe)
		case *parse.IfNode:
			visit(n.Pipe)
			visit(n.List)
			visit(n.ElseList)
		case *parse.RangeNode:
			visit(n.Pipe)
			visit(n.List)
			visit(n.ElseList)
		case *parse.WithNode:
			visit(n.Pipe)
			visit(n.List)
			visit(n.ElseList)
		case *parse.TemplateNode:
			visit(n.Pipe)
		case *parse.PipeNode:
			if n == nil {
				return
			}
			for _, cmd := range n.Cmds {
				visit(cmd)
			}
		case *parse.CommandNode:
			for i, a := range n.Args {
				if id, ok := a.(*parse.IdentifierNode); ok && id.Ident == "printf" {
					if i != 0 || len(n.Args) < 2 {
						bad = id
						return
					}
					f, ok := n.Args[1].(*parse.StringNode)
					if !ok || !checkFormat(f.Text) {
						bad = n.Args[1]
						return
					}
				}
				visit(a)
			}
		case *parse.IdentifierNode:
			if f := s.funcs[n.Ident]; f == nil || f.Forbidden {
				bad = n
			}
		case *parse.ChainNode:
			visit(n.Node)
		case *parse.NumberNode:
			if n.IsComplex && !n.IsFloat && !n.IsInt {
				bad = n
			}
		}
	}
	visit(t.Root)
	if bad == nil {
		return nil
	}
	loc, ctx := t.ErrorContext(bad)
	return &Error{Code: CodeForbidden, Loc: loc, Context: clip(ctx, maxContext)}
}

// Shape is what one source provides and calls (#628, T16 §4.11): Provides its name and the
// names it defines, Calls every name a {{template}} action names; both sorted and unique.
type Shape struct{ Provides, Calls []string }

// Inspect parses src as name with s's functions and returns its shape; s is unchanged. A syntax
// error is *Error parse, a forbidden form *Error forbidden (as Parse).
func (s *Set) Inspect(name, src string) (Shape, error) {
	trees, err := s.parse(name, src)
	if err != nil {
		return Shape{}, err
	}
	provides := make([]string, 0, len(trees))
	calls := map[string]bool{}
	for n, t := range trees {
		provides = append(provides, n)
		if err := s.check(t); err != nil {
			return Shape{}, err
		}
		templateCalls(t.Root, calls)
	}
	sort.Strings(provides)
	out := Shape{Provides: provides, Calls: make([]string, 0, len(calls))}
	for c := range calls {
		out.Calls = append(out.Calls, c)
	}
	sort.Strings(out.Calls)
	return out, nil
}

// templateCalls adds the name of every {{template}} action under n to out.
func templateCalls(n parse.Node, out map[string]bool) {
	switch n := n.(type) {
	case *parse.ListNode:
		if n == nil {
			return
		}
		for _, x := range n.Nodes {
			templateCalls(x, out)
		}
	case *parse.IfNode:
		templateCalls(n.List, out)
		templateCalls(n.ElseList, out)
	case *parse.RangeNode:
		templateCalls(n.List, out)
		templateCalls(n.ElseList, out)
	case *parse.WithNode:
		templateCalls(n.List, out)
		templateCalls(n.ElseList, out)
	case *parse.TemplateNode:
		out[n.Name] = true
	}
}

// WithAll returns a new set with every source added in name order; s is unchanged. It fails as
// With does on the first source that does not add.
func (s *Set) WithAll(sources map[string]string) (*Set, error) {
	out := &Set{trees: maps.Clone(s.trees), funcs: s.funcs, names: s.names}
	names := make([]string, 0, len(sources))
	for n := range sources {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		if err := out.add(n, sources[n]); err != nil {
			return nil, err
		}
	}
	return out, nil
}
