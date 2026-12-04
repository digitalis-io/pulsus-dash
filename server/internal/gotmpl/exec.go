package gotmpl

import (
	"context"
	"errors"
	"strings"
	"text/template/parse"
	"time"
)

// Options configure one execution. Hook sees every action value, before it is escaped; its
// error ends the execution with ErrHook.
type Options struct {
	Mode   Mode
	Limits Limits
	Hook   func(string) (string, error)
}

// missing marks the absence of a pipeline's final argument.
type missingT struct{}

var missing any = missingT{}

// The control signals of break and continue.
var (
	errBreak    = errors.New("gotmpl: break")
	errContinue = errors.New("gotmpl: continue")
)

type variable struct {
	name  string
	value any
}

// state is one template's walk.
type state struct {
	set     *Set
	tree    *parse.Tree
	c       *Call
	out     *output
	alt     *output // the second escaping of ExecuteBoth, or nil
	altMode Mode
	o       *Options
	vars    []variable
	node    parse.Node
	depth   int
}

// failure is an error at a node, kept until the execution returns.
type failure struct {
	err  error
	tree *parse.Tree
	node parse.Node
}

func (f *failure) Error() string { return f.err.Error() }

// Execute runs the template name over data. Any failure answers "" with a *Error (or ErrHook);
// a panic is exec.
func (s *Set) Execute(ctx context.Context, name string, data any, o Options) (string, error) {
	out, _, err := s.execute(ctx, name, data, o, nil)
	return out, err
}

// ExecuteBoth runs the template once and returns its output escaped in o.Mode and, from the same
// evaluation (the same values through the same hook calls, charged once), escaped in second. The
// second output has its own output budget and write counter, which never touch the primary
// execution's: if it overflows, only it is lost (ok false), and the primary result is exactly
// Execute's.
func (s *Set) ExecuteBoth(ctx context.Context, name string, data any, o Options, second Mode) (out, alt string, ok bool, err error) {
	var st *state
	out, alt, st, err = s.run(ctx, name, data, o, &second)
	if err != nil {
		return "", "", false, err
	}
	return out, alt, !st.alt.lost, nil
}

func (s *Set) execute(ctx context.Context, name string, data any, o Options, second *Mode) (string, string, error) {
	out, alt, _, err := s.run(ctx, name, data, o, second)
	return out, alt, err
}

func (s *Set) run(ctx context.Context, name string, data any, o Options, second *Mode) (out, alt string, st *state, err error) {
	o.Limits = o.Limits.withDefaults()
	t := s.trees[name]
	if t == nil || t.Root == nil {
		return "", "", nil, &Error{Code: CodeExec, Loc: name}
	}
	c := newCall(ctx, o.Limits)
	st = &state{set: s, tree: t, c: c, out: &output{c: c, lim: o.Limits.Output}, o: &o, vars: []variable{{"$", data}}}
	if second != nil {
		// Its own counter: the second output's writes are charged there, never on c.
		st.alt, st.altMode = &output{c: newCall(context.Background(), o.Limits), lim: o.Limits.Output}, *second
	}
	defer func() {
		if p := recover(); p != nil {
			out, alt, err = "", "", &Error{Code: CodeExec, Loc: name}
		}
	}()
	if err := c.Check(); err != nil {
		return "", "", st, st.result(st.fail(err))
	}
	if err := st.walk(data, t.Root); err != nil {
		return "", "", st, st.result(err)
	}
	if err := c.Check(); err != nil {
		return "", "", st, st.result(st.fail(err))
	}
	if st.alt != nil && !st.alt.lost {
		alt = string(st.alt.b)
	}
	return string(st.out.b), alt, st, nil
}

// result turns a walk's error into the API's.
func (s *state) result(err error) error {
	if errors.Is(err, ErrHook) {
		return ErrHook
	}
	tree, node := s.tree, s.node
	var f *failure
	if errors.As(err, &f) {
		tree, node, err = f.tree, f.node, f.err
	}
	e := &Error{Code: CodeExec}
	var be *budgetError
	if errors.As(err, &be) {
		e.Code = be.code
	} else if errors.Is(err, errBreak) || errors.Is(err, errContinue) {
		e.Code = CodeExec
	}
	if tree != nil && node != nil {
		loc, ctx := tree.ErrorContext(node)
		e.Loc, e.Context = loc, clip(ctx, maxContext)
	} else if tree != nil {
		e.Loc = tree.ParseName
	}
	return e
}

func (s *state) at(n parse.Node) { s.node = n }

// fail records err at the current node (the first failure wins).
func (s *state) fail(err error) error {
	var f *failure
	if errors.As(err, &f) || errors.Is(err, ErrHook) || errors.Is(err, errBreak) || errors.Is(err, errContinue) {
		return err
	}
	return &failure{err: err, tree: s.tree, node: s.node}
}

func (s *state) mark() int            { return len(s.vars) }
func (s *state) pop(m int)            { s.vars = s.vars[:m] }
func (s *state) push(n string, v any) { s.vars = append(s.vars, variable{n, v}) }

// setVar assigns to a declared variable; an undefined one is an exec error at the current node,
// as in the standard executor.
func (s *state) setVar(name string, v any) error {
	for i := len(s.vars) - 1; i >= 0; i-- {
		if s.vars[i].name == name {
			s.vars[i].value = v
			return nil
		}
	}
	return s.fail(errExec)
}

func (s *state) setTopVar(n int, v any) { s.vars[len(s.vars)-n].value = v }

func (s *state) varValue(name string) (any, error) {
	for i := len(s.vars) - 1; i >= 0; i-- {
		if s.vars[i].name == name {
			return s.vars[i].value, nil
		}
	}
	return nil, s.fail(errExec)
}

func (s *state) walk(dot any, node parse.Node) error {
	s.at(node)
	if err := s.c.Step(1); err != nil {
		return s.fail(err)
	}
	switch n := node.(type) {
	case *parse.ActionNode:
		v, err := s.evalPipeline(dot, n.Pipe)
		if err != nil {
			return err
		}
		if len(n.Pipe.Decl) == 0 {
			return s.printValue(n, v)
		}
		return nil
	case *parse.BreakNode:
		return errBreak
	case *parse.ContinueNode:
		return errContinue
	case *parse.CommentNode:
		return nil
	case *parse.IfNode:
		return s.walkIfOrWith(false, dot, n.Pipe, n.List, n.ElseList)
	case *parse.WithNode:
		return s.walkIfOrWith(true, dot, n.Pipe, n.List, n.ElseList)
	case *parse.ListNode:
		for _, x := range n.Nodes {
			if err := s.walk(dot, x); err != nil {
				return err
			}
		}
		return nil
	case *parse.RangeNode:
		return s.walkRange(dot, n)
	case *parse.TemplateNode:
		return s.walkTemplate(dot, n)
	case *parse.TextNode:
		if _, err := s.out.Write(n.Text); err != nil {
			return s.fail(err)
		}
		if s.alt != nil && !s.alt.lost {
			if _, err := s.alt.Write(n.Text); err != nil {
				s.alt.lost = true
			}
		}
		return nil
	}
	return s.fail(errExec)
}

func (s *state) walkIfOrWith(with bool, dot any, pipe *parse.PipeNode, list, elseList *parse.ListNode) error {
	defer s.pop(s.mark())
	v, err := s.evalPipeline(dot, pipe)
	if err != nil {
		return err
	}
	if truth(v) {
		if with {
			return s.walk(v, list)
		}
		return s.walk(dot, list)
	}
	if elseList != nil {
		return s.walk(dot, elseList)
	}
	return nil
}

func (s *state) walkRange(dot any, r *parse.RangeNode) error {
	s.at(r)
	defer s.pop(s.mark())
	val, err := s.evalPipeline(dot, r.Pipe)
	if err != nil {
		return err
	}
	mark := s.mark()
	one := func(index, elem any) (bool, error) {
		if err := s.c.Step(1); err != nil {
			return false, s.fail(err)
		}
		if len(r.Pipe.Decl) > 0 {
			if r.Pipe.IsAssign {
				if len(r.Pipe.Decl) > 1 {
					if err := s.setVar(r.Pipe.Decl[0].Ident[0], index); err != nil {
						return false, err
					}
				} else if err := s.setVar(r.Pipe.Decl[0].Ident[0], elem); err != nil {
					return false, err
				}
			} else {
				s.setTopVar(1, elem)
			}
		}
		if len(r.Pipe.Decl) > 1 {
			if r.Pipe.IsAssign {
				if err := s.setVar(r.Pipe.Decl[1].Ident[0], elem); err != nil {
					return false, err
				}
			} else {
				s.setTopVar(2, index)
			}
		}
		err := s.walk(elem, r.List)
		s.pop(mark)
		switch {
		case errors.Is(err, errBreak):
			return true, nil
		case errors.Is(err, errContinue):
			return false, nil
		}
		return false, err
	}
	ran := false
	switch v := val.(type) {
	case int, int64:
		if len(r.Pipe.Decl) > 1 {
			return s.fail(errExec)
		}
		n := asInt(v)
		for i := int64(0); i < n; i++ {
			ran = true
			var e any = int(i)
			if _, is64 := v.(int64); is64 {
				e = i
			}
			stop, err := one(nil, e)
			if err != nil {
				return err
			}
			if stop {
				break
			}
		}
	case nil:
	default:
		if n, ok := listLen(v); ok {
			for i := 0; i < n; i++ {
				ran = true
				stop, err := one(i, listAt(v, i))
				if err != nil {
					return err
				}
				if stop {
					break
				}
			}
			break
		}
		if isMap(v) {
			keys, _, err := mapKeys(s.c, v)
			if err != nil {
				return s.fail(err)
			}
			for _, k := range keys {
				ran = true
				e, _ := mapGet(v, k)
				stop, err := one(k, e)
				if err != nil {
					return err
				}
				if stop {
					break
				}
			}
			break
		}
		return s.fail(errExec)
	}
	if !ran && r.ElseList != nil {
		return s.walk(dot, r.ElseList)
	}
	return nil
}

func (s *state) walkTemplate(dot any, t *parse.TemplateNode) error {
	s.at(t)
	tree := s.set.trees[t.Name]
	if tree == nil || tree.Root == nil {
		return s.fail(errExec)
	}
	if s.depth+1 >= s.o.Limits.Depth {
		return s.fail(s.c.fail(CodeDepth))
	}
	d, err := s.evalPipeline(dot, t.Pipe)
	if err != nil {
		return err
	}
	ns := &state{set: s.set, tree: tree, c: s.c, out: s.out, alt: s.alt, altMode: s.altMode, o: s.o, vars: []variable{{"$", d}}, depth: s.depth + 1}
	return ns.walk(d, tree.Root)
}

func (s *state) evalPipeline(dot any, pipe *parse.PipeNode) (any, error) {
	if pipe == nil {
		return nil, nil
	}
	s.at(pipe)
	v := missing
	for _, cmd := range pipe.Cmds {
		var err error
		if v, err = s.evalCommand(dot, cmd, v); err != nil {
			return nil, err
		}
	}
	for _, d := range pipe.Decl {
		if pipe.IsAssign {
			if err := s.setVar(d.Ident[0], v); err != nil {
				return nil, err
			}
		} else {
			s.push(d.Ident[0], v)
		}
	}
	return v, nil
}

func (s *state) notAFunction(args []parse.Node, final any) error {
	if len(args) > 1 || final != missing {
		return s.fail(errExec)
	}
	return nil
}

func (s *state) evalCommand(dot any, cmd *parse.CommandNode, final any) (any, error) {
	s.at(cmd)
	if err := s.c.Step(1); err != nil {
		return nil, s.fail(err)
	}
	first := cmd.Args[0]
	switch n := first.(type) {
	case *parse.FieldNode:
		return s.evalFieldNode(dot, n, cmd.Args, final)
	case *parse.ChainNode:
		return s.evalChainNode(dot, n, cmd.Args, final)
	case *parse.IdentifierNode:
		return s.evalFunction(dot, n, cmd, cmd.Args, final)
	case *parse.PipeNode:
		if err := s.notAFunction(cmd.Args, final); err != nil {
			return nil, err
		}
		return s.evalPipeline(dot, n)
	case *parse.VariableNode:
		return s.evalVariableNode(dot, n, cmd.Args, final)
	}
	s.at(first)
	if err := s.notAFunction(cmd.Args, final); err != nil {
		return nil, err
	}
	switch w := first.(type) {
	case *parse.BoolNode:
		return w.True, nil
	case *parse.DotNode:
		return dot, nil
	case *parse.NumberNode:
		return s.idealConstant(w)
	case *parse.StringNode:
		return w.Text, nil
	}
	return nil, s.fail(errExec)
}

func (s *state) idealConstant(n *parse.NumberNode) (any, error) {
	s.at(n)
	switch {
	case n.IsComplex && !n.IsFloat && !n.IsInt:
		return nil, s.fail(errExec)
	case n.IsFloat && !isHexInt(n.Text) && !isRuneInt(n.Text) && strings.ContainsAny(n.Text, ".eEpP"):
		return n.Float64, nil
	case n.IsInt:
		return int(n.Int64), nil
	}
	return nil, s.fail(errExec)
}

func isRuneInt(s string) bool { return len(s) > 0 && s[0] == '\'' }

func isHexInt(s string) bool {
	return len(s) > 2 && s[0] == '0' && (s[1] == 'x' || s[1] == 'X') && !strings.ContainsAny(s, "pP")
}

func (s *state) evalFieldNode(dot any, f *parse.FieldNode, args []parse.Node, final any) (any, error) {
	s.at(f)
	return s.evalFieldChain(dot, dot, f, f.Ident, args, final)
}

func (s *state) evalChainNode(dot any, ch *parse.ChainNode, args []parse.Node, final any) (any, error) {
	s.at(ch)
	if len(ch.Field) == 0 || ch.Node.Type() == parse.NodeNil {
		return nil, s.fail(errExec)
	}
	v, err := s.evalArg(dot, ch.Node)
	if err != nil {
		return nil, err
	}
	return s.evalFieldChain(dot, v, ch, ch.Field, args, final)
}

func (s *state) evalVariableNode(dot any, vn *parse.VariableNode, args []parse.Node, final any) (any, error) {
	s.at(vn)
	v, err := s.varValue(vn.Ident[0])
	if err != nil {
		return nil, err
	}
	if len(vn.Ident) == 1 {
		if err := s.notAFunction(args, final); err != nil {
			return nil, err
		}
		return v, nil
	}
	return s.evalFieldChain(dot, v, vn, vn.Ident[1:], args, final)
}

func (s *state) evalFieldChain(dot, recv any, node parse.Node, ident []string, args []parse.Node, final any) (any, error) {
	n := len(ident)
	if err := s.c.Step(n); err != nil {
		return nil, s.fail(err)
	}
	for i := 0; i < n-1; i++ {
		var err error
		if recv, err = s.evalField(dot, ident[i], node, nil, missing, recv); err != nil {
			return nil, err
		}
	}
	return s.evalField(dot, ident[n-1], node, args, final, recv)
}

// evalArgs evaluates a call's arguments after its first word, then the final value.
func (s *state) evalArgs(dot any, args []parse.Node, final any) ([]any, error) {
	n := 0
	if len(args) > 1 {
		n = len(args) - 1
	}
	if final != missing {
		n++
	}
	if n == 0 {
		return nil, nil
	}
	if err := s.c.Alloc(boxSize * n); err != nil {
		return nil, s.fail(err)
	}
	argv := make([]any, 0, n)
	for _, a := range args[1:] {
		v, err := s.evalArg(dot, a)
		if err != nil {
			return nil, err
		}
		argv = append(argv, v)
	}
	if final != missing {
		argv = append(argv, final)
	}
	return argv, nil
}

func (s *state) evalField(dot any, name string, node parse.Node, args []parse.Node, final, recv any) (any, error) {
	if recv == nil {
		return nil, nil
	}
	hasArgs := len(args) > 1 || final != missing
	if f, ok := recv.(Fields); ok {
		var argv []any
		if hasArgs {
			var err error
			if argv, err = s.evalArgs(dot, args, final); err != nil {
				return nil, err
			}
		}
		v, err := f.TmplField(s.c, name, argv)
		if err == nil {
			return v, nil
		}
		if !errors.Is(err, ErrNoField) {
			s.at(node)
			return nil, s.fail(err)
		}
	}
	if t, ok := recv.(time.Time); ok {
		var argv []any
		if hasArgs {
			var err error
			if argv, err = s.evalArgs(dot, args, final); err != nil {
				return nil, err
			}
		}
		v, err := timeMethod(s.c, t, name, argv)
		if err != nil {
			s.at(node)
			return nil, s.fail(err)
		}
		return v, nil
	}
	if isMap(recv) {
		if hasArgs {
			return nil, s.fail(errExec)
		}
		v, ok := mapGet(recv, name)
		if !ok {
			if _, str := recv.(map[string]string); str {
				return "", nil
			}
		}
		return v, nil
	}
	return nil, s.fail(errExec)
}

func (s *state) evalFunction(dot any, id *parse.IdentifierNode, cmd parse.Node, args []parse.Node, final any) (any, error) {
	s.at(id)
	f := s.set.funcs[id.Ident]
	if f == nil || f.Forbidden || (f.Fn == nil && id.Ident != "and" && id.Ident != "or") {
		return nil, s.fail(errExec)
	}
	if id.Ident == "and" || id.Ident == "or" {
		return s.andOr(dot, id.Ident == "or", args, final)
	}
	argv, err := s.evalArgs(dot, args, final)
	if err != nil {
		return nil, err
	}
	v, err := f.Fn(s.c, argv)
	if err != nil {
		s.at(cmd)
		return nil, s.fail(err)
	}
	return v, nil
}

// andOr short-circuits: the first argument whose truth decides, else the last.
func (s *state) andOr(dot any, or bool, args []parse.Node, final any) (any, error) {
	if len(args) < 2 && final == missing {
		return nil, s.fail(errExec)
	}
	var v any
	for _, a := range args[1:] {
		var err error
		if v, err = s.evalArg(dot, a); err != nil {
			return nil, err
		}
		if truth(v) == or {
			return v, nil
		}
	}
	if final != missing {
		v = final
	}
	return v, nil
}

func (s *state) evalArg(dot any, n parse.Node) (any, error) {
	s.at(n)
	if err := s.c.Step(1); err != nil {
		return nil, s.fail(err)
	}
	switch a := n.(type) {
	case *parse.DotNode:
		return dot, nil
	case *parse.NilNode:
		return nil, nil
	case *parse.FieldNode:
		return s.evalFieldNode(dot, a, []parse.Node{n}, missing)
	case *parse.VariableNode:
		return s.evalVariableNode(dot, a, nil, missing)
	case *parse.PipeNode:
		return s.evalPipeline(dot, a)
	case *parse.IdentifierNode:
		return s.evalFunction(dot, a, a, nil, missing)
	case *parse.ChainNode:
		return s.evalChainNode(dot, a, nil, missing)
	case *parse.BoolNode:
		return a.True, nil
	case *parse.NumberNode:
		return s.idealConstant(a)
	case *parse.StringNode:
		return a.Text, nil
	}
	return nil, s.fail(errExec)
}

// printValue writes an action's value: formatted, through the hook, then escaped.
func (s *state) printValue(n parse.Node, v any) error {
	s.at(n)
	var str string
	safe := false
	switch x := v.(type) {
	case nil:
		str = "<no value>"
	case string:
		str = x
	case HTML:
		str, safe = string(x), true
	default:
		b := s.c.Writer()
		if err := fmtValue(s.c, b, v); err != nil {
			return s.fail(err)
		}
		str = b.String()
	}
	if s.o.Hook != nil {
		h, err := s.o.Hook(str)
		if err != nil {
			return ErrHook
		}
		if err := s.c.Check(); err != nil {
			return s.fail(err)
		}
		str = h
	}
	m := s.o.Mode
	if safe && m == ModeHTML {
		m = ModeText
	}
	if err := escapeTo(s.out, m, str); err != nil {
		return s.fail(err)
	}
	if s.alt != nil && !s.alt.lost {
		am := s.altMode
		if safe && am == ModeHTML {
			am = ModeText
		}
		// The second output's failure loses only it.
		if err := escapeTo(s.alt, am, str); err != nil {
			s.alt.lost = true
		}
	}
	return nil
}
