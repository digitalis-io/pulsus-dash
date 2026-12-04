package gotmpl

import (
	"net/url"
	"time"
	"unicode"
	"unicode/utf8"
)

// builtins are the standard functions (and and or run in the executor) and the extended set
// (funcs.go). Every one charges the Call before it allocates (TestBuiltinsAllocOnlyViaBudget).
func builtins() []Func {
	return append([]Func{
		{Name: "and"}, {Name: "or"},
		{Name: "not", Fn: fnNot},
		{Name: "len", Fn: fnLen},
		{Name: "index", Fn: fnIndex},
		{Name: "slice", Fn: fnSlice},
		{Name: "eq", Fn: fnEq},
		{Name: "ne", Fn: fnNe},
		{Name: "lt", Fn: fnLt},
		{Name: "le", Fn: fnLe},
		{Name: "gt", Fn: fnGt},
		{Name: "ge", Fn: fnGe},
		{Name: "print", Fn: fnPrint},
		{Name: "println", Fn: fnPrintln},
		{Name: "printf", Fn: fnPrintf},
		{Name: "html", Fn: fnHTML},
		{Name: "js", Fn: fnJS},
		{Name: "urlquery", Fn: fnURLQuery},
		{Name: "call", Forbidden: true},
	}, extended()...)
}

func fnNot(_ *Call, args []any) (any, error) {
	if len(args) != 1 {
		return nil, errExec
	}
	return !truth(args[0]), nil
}

func fnLen(c *Call, args []any) (any, error) {
	if len(args) != 1 {
		return nil, errExec
	}
	n, ok := length(args[0])
	if !ok {
		return nil, errExec
	}
	return c.Int(n)
}

// indexOf is an index argument within [0, limit].
func indexOf(v any, limit int) (int, error) {
	switch v.(type) {
	case int, int64:
	default:
		return 0, errExec
	}
	x := asInt(v)
	if x < 0 || x > int64(limit) {
		return 0, errExec
	}
	return int(x), nil
}

func fnIndex(c *Call, args []any) (any, error) {
	if len(args) < 1 {
		return nil, errExec
	}
	item := args[0]
	if item == nil {
		return nil, errExec
	}
	for _, ix := range args[1:] {
		if err := c.Step(1); err != nil {
			return nil, err
		}
		switch it := item.(type) {
		case string:
			i, err := indexOf(ix, len(it))
			if err != nil || i == len(it) {
				return nil, errExec
			}
			item = int(it[i])
			continue
		}
		if n, ok := listLen(item); ok {
			i, err := indexOf(ix, n)
			if err != nil || i == n {
				return nil, errExec
			}
			item = listAt(item, i)
			continue
		}
		if isMap(item) {
			k, ok := ix.(string)
			if !ok {
				return nil, errExec
			}
			v, found := mapGet(item, k)
			if !found {
				if _, str := item.(map[string]string); str {
					v = ""
				}
			}
			item = v
			continue
		}
		return nil, errExec
	}
	if s, ok := item.(string); ok {
		return c.Str(s)
	}
	return item, nil
}

// fnSlice is slice item [i [j [k]]] with the standard bounds: every index at most the capacity
// (a string's is its length), i ≤ j ≤ k; the result has length j − i and capacity k − i. A
// string takes at most two indexes.
func fnSlice(c *Call, args []any) (any, error) {
	if len(args) < 1 || len(args) > 4 || args[0] == nil {
		return nil, errExec
	}
	item := args[0]
	var n, capacity int
	switch it := item.(type) {
	case string:
		if len(args) == 4 {
			return nil, errExec
		}
		n, capacity = len(it), len(it)
	case []string:
		n, capacity = len(it), cap(it)
	case []any:
		n, capacity = len(it), cap(it)
	case Slicer:
		n, _ = listLen(item)
		capacity = it.Cap()
	default:
		return nil, errExec
	}
	idx := [3]int{0, n, capacity}
	for i, a := range args[1:] {
		x, err := indexOf(a, capacity)
		if err != nil {
			return nil, err
		}
		idx[i] = x
	}
	if idx[0] > idx[1] || idx[1] > idx[2] {
		return nil, errExec
	}
	i, j, k := idx[0], idx[1], idx[2]
	if len(args) < 4 {
		k = capacity
	}
	switch it := item.(type) {
	case string:
		return c.Str(it[i:j])
	case []string:
		if err := c.Alloc(24); err != nil {
			return nil, err
		}
		return it[i:j:k], nil
	case []any:
		if err := c.Alloc(24); err != nil {
			return nil, err
		}
		return it[i:j:k], nil
	case Slicer:
		if err := c.Alloc(24); err != nil {
			return nil, err
		}
		return it.Slice(i, j, k), nil
	}
	return nil, errExec
}

func fnEq(_ *Call, args []any) (any, error) {
	if len(args) < 2 {
		return nil, errExec
	}
	return eq(args[0], args[1:])
}

func fnNe(_ *Call, args []any) (any, error) {
	if len(args) != 2 {
		return nil, errExec
	}
	t, err := eq(args[0], args[1:])
	return !t, err
}

func fnLt(_ *Call, args []any) (any, error) {
	if len(args) != 2 {
		return nil, errExec
	}
	return lt(args[0], args[1])
}

func fnLe(_ *Call, args []any) (any, error) {
	if len(args) != 2 {
		return nil, errExec
	}
	t, err := lt(args[0], args[1])
	if t || err != nil {
		return t, err
	}
	return eq(args[0], args[1:])
}

func fnGt(c *Call, args []any) (any, error) {
	t, err := fnLe(c, args)
	if err != nil {
		return nil, err
	}
	return !t.(bool), nil
}

func fnGe(c *Call, args []any) (any, error) {
	t, err := fnLt(c, args)
	if err != nil {
		return nil, err
	}
	return !t.(bool), nil
}

func isStringArg(v any) bool {
	switch v.(type) {
	case string, HTML:
		return true
	}
	return false
}

// sprint writes args as fmt.Sprint (println: spaces always and a newline).
func sprint(c *Call, w sink, args []any, ln bool) error {
	for i, a := range args {
		if i > 0 && (ln || (!isStringArg(a) && !isStringArg(args[i-1]))) {
			if _, err := w.WriteString(" "); err != nil {
				return err
			}
		}
		if err := fmtValue(c, w, a); err != nil {
			return err
		}
	}
	if ln {
		_, err := w.WriteString("\n")
		return err
	}
	return nil
}

func fnPrint(c *Call, args []any) (any, error) {
	b := c.Writer()
	if err := sprint(c, b, args, false); err != nil {
		return nil, err
	}
	return b.String(), nil
}

func fnPrintln(c *Call, args []any) (any, error) {
	b := c.Writer()
	if err := sprint(c, b, args, true); err != nil {
		return nil, err
	}
	return b.String(), nil
}

func fnPrintf(c *Call, args []any) (any, error) {
	if len(args) < 1 {
		return nil, errExec
	}
	f, ok := args[0].(string)
	if !ok {
		return nil, errExec
	}
	scratch, err := c.scratchBuf()
	if err != nil {
		return nil, err
	}
	var cnt counter
	if err := runFormat(c, &cnt, scratch, f, args[1:]); err != nil {
		return nil, err
	}
	b, err := c.Exact(cnt.n)
	if err != nil {
		return nil, err
	}
	if err := runFormat(c, builderSink{b}, scratch, f, args[1:]); err != nil {
		return nil, err
	}
	return b.String(), nil
}

// evalArgsText is text/template's argument text of html, js and urlquery: one string as is,
// otherwise fmt.Sprint of the values (a nil one as "<no value>").
func evalArgsText(c *Call, args []any) (string, error) {
	if len(args) == 1 {
		if s, ok := args[0].(string); ok {
			return s, nil
		}
	}
	b := c.Writer()
	for i, a := range args {
		if i > 0 && !isStringArg(a) && !isStringArg(args[i-1]) && a != nil && args[i-1] != nil {
			if _, err := b.WriteString(" "); err != nil {
				return "", err
			}
		}
		if a == nil {
			if _, err := b.WriteString("<no value>"); err != nil {
				return "", err
			}
			continue
		}
		if err := fmtValue(c, b, a); err != nil {
			return "", err
		}
	}
	return b.String(), nil
}

func fnHTML(c *Call, args []any) (any, error) {
	s, err := evalArgsText(c, args)
	if err != nil {
		return nil, err
	}
	b := c.Writer()
	if err := htmlEscapeTo(b, s); err != nil {
		return nil, err
	}
	return b.String(), nil
}

func fnJS(c *Call, args []any) (any, error) {
	s, err := evalArgsText(c, args)
	if err != nil {
		return nil, err
	}
	b := c.Writer()
	if err := jsEscapeTo(c, b, s); err != nil {
		return nil, err
	}
	return b.String(), nil
}

func fnURLQuery(c *Call, args []any) (any, error) {
	s, err := evalArgsText(c, args)
	if err != nil {
		return nil, err
	}
	if err := c.Value(3 * len(s)); err != nil {
		return nil, err
	}
	if err := c.Alloc(3 * len(s)); err != nil {
		return nil, err
	}
	return url.QueryEscape(s), nil
}

// jsEscapeTo streams s as text/template's JSEscapeString does.
func jsEscapeTo(c *Call, w sink, s string) error {
	start := 0
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		var e string
		switch {
		case r == '\\':
			e = `\\`
		case r == '\'':
			e = `\'`
		case r == '"':
			e = `\"`
		case r == '<':
			e = `\u003C`
		case r == '>':
			e = `\u003E`
		case r == '&':
			e = `\u0026`
		case r == '=':
			e = `\u003D`
		case r < ' ' || (r >= utf8.RuneSelf && !unicode.IsPrint(r)):
		default:
			i += size
			continue
		}
		if start < i {
			if _, err := w.WriteString(s[start:i]); err != nil {
				return err
			}
		}
		if e != "" {
			if _, err := w.WriteString(e); err != nil {
				return err
			}
		} else {
			b := append(c.num[:0], '\\', 'u')
			top := 12
			for r>>uint(top+4) != 0 {
				top += 4
			}
			for sh := top; sh >= 0; sh -= 4 {
				b = append(b, "0123456789ABCDEF"[(r>>uint(sh))&0xF])
			}
			if _, err := w.Write(b); err != nil {
				return err
			}
		}
		i += size
		start = i
	}
	if start < len(s) {
		_, err := w.WriteString(s[start:])
		return err
	}
	return nil
}

// timeMethod is the value methods of time.Time a template may call.
func timeMethod(c *Call, t time.Time, name string, args []any) (any, error) {
	switch name {
	case "Format":
		if len(args) != 1 {
			return nil, errExec
		}
		layout, ok := args[0].(string)
		if !ok {
			return nil, errExec
		}
		return formatTime(c, t, layout)
	case "Unix", "UnixMilli", "UTC", "IsZero":
		if len(args) != 0 {
			return nil, errExec
		}
	default:
		return nil, errExec
	}
	switch name {
	case "Unix":
		return c.Int64(t.Unix())
	case "UnixMilli":
		return c.Int64(t.UnixMilli())
	case "UTC":
		return c.Time(t.UTC())
	}
	return t.IsZero(), nil
}

// formatTime charges a bound on the layout's expansion, then formats.
func formatTime(c *Call, t time.Time, layout string) (any, error) {
	n := 5*len(layout) + 64
	if err := c.Value(n); err != nil {
		return nil, err
	}
	if err := c.Alloc(2 * n); err != nil {
		return nil, err
	}
	return t.Format(layout), nil
}
