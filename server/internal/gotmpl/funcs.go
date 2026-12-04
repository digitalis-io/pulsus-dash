package gotmpl

import (
	"math"
	"net/url"
	"regexp"
	"regexp/syntax"
	"strconv"
	"strings"
	"time"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// extended is the template library beyond the standard functions (T16 §4.11). now, since and
// call are forbidden: no clock and no reflection reach a template.
func extended() []Func {
	return []Func{
		{Name: "toUpper", Fn: fnToUpper},
		{Name: "toLower", Fn: fnToLower},
		{Name: "title", Fn: fnTitle},
		{Name: "trimSpace", Fn: fnTrimSpace},
		{Name: "contains", Fn: fnContains},
		{Name: "hasPrefix", Fn: fnHasPrefix},
		{Name: "hasSuffix", Fn: fnHasSuffix},
		{Name: "join", Fn: fnJoin},
		{Name: "stringSlice", Fn: fnStringSlice},
		{Name: "list", Fn: fnList},
		{Name: "append", Fn: fnAppend},
		{Name: "dict", Fn: fnDict},
		{Name: "toJson", Fn: fnToJSON},
		{Name: "safeUrl", Fn: fnSafeURL},
		{Name: "urlUnescape", Fn: fnURLUnescape},
		{Name: "humanizeDuration", Fn: fnHumanizeDuration},
		{Name: "safeHtml", Fn: fnSafeHTML},
		{Name: "date", Fn: fnDate},
		{Name: "tz", Fn: fnTZ},
		{Name: "add", Fn: fnAdd},
		{Name: "sub", Fn: fnSub},
		{Name: "match", Fn: fnMatch},
		{Name: "reReplaceAll", Fn: fnReReplaceAll},
		{Name: "toDate", Fn: fnToDate},
		{Name: "now", Forbidden: true},
		{Name: "since", Forbidden: true},
	}
}

// str1 is the one string argument of a function.
func str1(args []any) (string, bool) {
	if len(args) != 1 {
		return "", false
	}
	s, ok := args[0].(string)
	return s, ok
}

// str2 is the two string arguments of a function.
func str2(args []any) (string, string, bool) {
	if len(args) != 2 {
		return "", "", false
	}
	a, ok1 := args[0].(string)
	b, ok2 := args[1].(string)
	return a, b, ok1 && ok2
}

func fnToUpper(c *Call, args []any) (any, error) {
	if err := chargeCase(c, args); err != nil {
		return nil, err
	}
	return strings.ToUpper(args[0].(string)), nil
}

func fnToLower(c *Call, args []any) (any, error) {
	if err := chargeCase(c, args); err != nil {
		return nil, err
	}
	return strings.ToLower(args[0].(string)), nil
}

func fnTitle(c *Call, args []any) (any, error) {
	if err := chargeCase(c, args); err != nil {
		return nil, err
	}
	return cases.Title(language.English).String(args[0].(string)), nil
}

// chargeCase charges a case mapping: 3 · len (a rune can grow to three bytes).
func chargeCase(c *Call, args []any) error {
	s, ok := str1(args)
	if !ok {
		return errExec
	}
	if err := c.Value(3 * len(s)); err != nil {
		return err
	}
	return c.Alloc(3*len(s) + boxSize)
}

func fnTrimSpace(c *Call, args []any) (any, error) {
	s, ok := str1(args)
	if !ok {
		return nil, errExec
	}
	return c.Str(strings.TrimSpace(s))
}

func fnContains(_ *Call, args []any) (any, error) {
	sub, s, ok := str2(args)
	if !ok {
		return nil, errExec
	}
	return strings.Contains(s, sub), nil
}

func fnHasPrefix(_ *Call, args []any) (any, error) {
	p, s, ok := str2(args)
	if !ok {
		return nil, errExec
	}
	return strings.HasPrefix(s, p), nil
}

func fnHasSuffix(_ *Call, args []any) (any, error) {
	p, s, ok := str2(args)
	if !ok {
		return nil, errExec
	}
	return strings.HasSuffix(s, p), nil
}

// fnJoin is join sep list: strings as they are, other elements as %v.
func fnJoin(c *Call, args []any) (any, error) {
	if len(args) != 2 {
		return nil, errExec
	}
	sep, ok := args[0].(string)
	if !ok {
		return nil, errExec
	}
	n, ok := listLen(args[1])
	if !ok {
		return nil, errExec
	}
	b := c.Writer()
	if err := c.Enter(); err != nil {
		return nil, err
	}
	defer c.Leave()
	for i := range n {
		if err := c.Visit(); err != nil {
			return nil, err
		}
		if i > 0 {
			if _, err := b.WriteString(sep); err != nil {
				return nil, err
			}
		}
		if err := fmtValue(c, b, listAt(args[1], i)); err != nil {
			return nil, err
		}
	}
	return b.String(), nil
}

func fnStringSlice(c *Call, args []any) (any, error) {
	out, err := c.Strings(len(args))
	if err != nil {
		return nil, err
	}
	for _, a := range args {
		s, ok := a.(string)
		if !ok {
			return nil, errExec
		}
		if err := c.Visit(); err != nil {
			return nil, err
		}
		if err := c.Alloc(len(s)); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, nil
}

// build copies elements into a new list: a Visit and Alloc(DeepSize) per element.
func build(c *Call, elems []any, extra any, hasExtra bool) (any, error) {
	n := len(elems)
	if hasExtra {
		n++
	}
	if n == 0 {
		if err := c.Alloc(headerSize); err != nil {
			return nil, err
		}
		return &seq{}, nil
	}
	size := headerSize
	items, err := c.Slice(n)
	if err != nil {
		return nil, err
	}
	add := func(x any) error {
		if err := c.Visit(); err != nil {
			return err
		}
		d := DeepSize(x)
		if err := c.Alloc(d); err != nil {
			return err
		}
		size += d
		items = append(items, x)
		return nil
	}
	for _, x := range elems {
		if err := add(x); err != nil {
			return nil, err
		}
	}
	if hasExtra {
		if err := add(extra); err != nil {
			return nil, err
		}
	}
	return &seq{items: items, size: size}, nil
}

func fnList(c *Call, args []any) (any, error) { return build(c, args, nil, false) }

// fnAppend is append list value: a new list.
func fnAppend(c *Call, args []any) (any, error) {
	if len(args) != 2 {
		return nil, errExec
	}
	n, ok := listLen(args[0])
	if !ok {
		return nil, errExec
	}
	elems, err := c.Slice(n)
	if err != nil {
		return nil, err
	}
	for i := range n {
		elems = append(elems, listAt(args[0], i))
	}
	return build(c, elems, args[1], true)
}

// fnDict is dict k v …: a Visit and Alloc(2 × (16 + len(k)) + DeepSize(v)) per entry, charged
// before the entry is inserted (the map's growth is within the doubled entry charge).
func fnDict(c *Call, args []any) (any, error) {
	if len(args)%2 != 0 {
		return nil, errExec
	}
	m, err := c.MapOf()
	if err != nil {
		return nil, err
	}
	for i := 0; i < len(args); i += 2 {
		k, ok := args[i].(string)
		if !ok {
			return nil, errExec
		}
		if err := c.Visit(); err != nil {
			return nil, err
		}
		if err := c.Alloc(2*(entrySize+len(k)) + DeepSize(args[i+1])); err != nil {
			return nil, err
		}
		m[k] = args[i+1]
	}
	return m, nil
}

func fnToJSON(c *Call, args []any) (any, error) {
	if len(args) != 1 {
		return nil, errExec
	}
	b := c.Writer()
	if err := jsonValue(c, b, args[0]); err != nil {
		return nil, err
	}
	return b.String(), nil
}

func fnSafeURL(c *Call, args []any) (any, error) {
	s, ok := str1(args)
	if !ok {
		return nil, errExec
	}
	return c.Str(s)
}

func fnURLUnescape(c *Call, args []any) (any, error) {
	s, ok := str1(args)
	if !ok {
		return nil, errExec
	}
	if err := c.Alloc(len(s) + boxSize); err != nil {
		return nil, err
	}
	out, err := url.QueryUnescape(s)
	if err != nil {
		return nil, errExec
	}
	return out, nil
}

func fnSafeHTML(c *Call, args []any) (any, error) {
	s, ok := str1(args)
	if !ok {
		return nil, errExec
	}
	if err := c.Alloc(boxSize); err != nil {
		return nil, err
	}
	return HTML(s), nil
}

// number is a numeric argument as a float64.
func number(v any) (float64, bool) {
	switch x := v.(type) {
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case float64:
		return x, true
	}
	return 0, false
}

// fnHumanizeDuration writes a number of seconds as days, hours, minutes and seconds ("1d 2h 3m
// 4s"; leading zero units dropped), under a minute with up to four significant digits ("1.5s"),
// and under a second in ms, µs or ns.
func fnHumanizeDuration(c *Call, args []any) (any, error) {
	if len(args) != 1 {
		return nil, errExec
	}
	v, ok := number(args[0])
	if !ok || math.IsNaN(v) || math.IsInf(v, 0) {
		return nil, errExec
	}
	if err := c.Alloc(64 + boxSize); err != nil {
		return nil, err
	}
	b := c.num[:0]
	if v < 0 {
		b = append(b, '-')
		v = -v
	}
	switch {
	case v == 0:
		b = append(b, "0s"...)
	case v >= 60:
		if v >= 1<<53 {
			return nil, errExec
		}
		total := int64(v)
		d, h, m, s := total/86400, total/3600%24, total/60%60, total%60
		started := false
		for _, p := range [...]struct {
			n    int64
			unit byte
		}{{d, 'd'}, {h, 'h'}, {m, 'm'}, {s, 's'}} {
			if p.n == 0 && !started {
				continue
			}
			if started {
				b = append(b, ' ')
			}
			started = true
			b = strconv.AppendInt(b, p.n, 10)
			b = append(b, p.unit)
		}
	case v >= 1:
		b = strconv.AppendFloat(b, v, 'g', 4, 64)
		b = append(b, 's')
	default:
		unit := "ms"
		v *= 1000
		if v < 1 {
			unit, v = "µs", v*1000
		}
		if v < 1 {
			unit, v = "ns", v*1000
		}
		b = strconv.AppendFloat(b, v, 'g', 4, 64)
		b = append(b, unit...)
	}
	return string(b), nil
}

// fnDate is date layout time.
func fnDate(c *Call, args []any) (any, error) {
	if len(args) != 2 {
		return nil, errExec
	}
	layout, ok1 := args[0].(string)
	t, ok2 := args[1].(time.Time)
	if !ok1 || !ok2 {
		return nil, errExec
	}
	return formatTime(c, t, layout)
}

// fnTZ is tz name time: the time in an embedded zone.
func fnTZ(c *Call, args []any) (any, error) {
	if len(args) != 2 {
		return nil, errExec
	}
	name, ok1 := args[0].(string)
	t, ok2 := args[1].(time.Time)
	if !ok1 || !ok2 || len(name) > 64 {
		return nil, errExec
	}
	if err := c.Alloc(tzCharge); err != nil {
		return nil, err
	}
	loc, err := zone(name)
	if err != nil {
		return nil, errExec
	}
	return t.In(loc), nil
}

// arith is add and sub: integers stay integers (overflow fails), any float makes a float.
func arith(c *Call, args []any, sign int64) (any, error) {
	if len(args) != 2 {
		return nil, errExec
	}
	_, ia := args[0].(float64)
	_, ib := args[1].(float64)
	if !ia && !ib {
		if basicKind(args[0]) != intKind || basicKind(args[1]) != intKind {
			return nil, errExec
		}
		a, b := asInt(args[0]), asInt(args[1])
		var r int64
		if sign < 0 {
			r = a - b
			if (b > 0 && r > a) || (b < 0 && r < a) {
				return nil, errExec
			}
		} else {
			r = a + b
			if (b > 0 && r < a) || (b < 0 && r > a) {
				return nil, errExec
			}
		}
		return c.Int64(r)
	}
	a, ok1 := number(args[0])
	b, ok2 := number(args[1])
	if !ok1 || !ok2 {
		return nil, errExec
	}
	r := a + float64(sign)*b
	if math.IsInf(r, 0) || math.IsNaN(r) {
		return nil, errExec
	}
	return c.Float(r)
}

func fnAdd(c *Call, args []any) (any, error) { return arith(c, args, 1) }
func fnSub(c *Call, args []any) (any, error) { return arith(c, args, -1) }

// compile compiles an RE2 pattern of at most 1 KiB, at most 32 per execution. The parsed pattern
// is sized before anything is compiled: its node count with counted repetitions expanded (what
// Simplify and the compiler would build) must be at most 2 000, and that size is charged.
func compile(c *Call, pattern string) (*regexp.Regexp, int, error) {
	if err := c.Regexp(pattern); err != nil {
		return nil, 0, err
	}
	tree, err := syntax.Parse(pattern, syntax.Perl)
	if err != nil {
		return nil, 0, errExec
	}
	n := expandedNodes(tree) + 1 // and the match instruction
	if n > maxRegexNodes {
		return nil, 0, c.fail(CodeMemory)
	}
	if err := c.Alloc(instSize * n); err != nil {
		return nil, 0, err
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		return nil, 0, errExec
	}
	if err := c.Check(); err != nil {
		return nil, 0, err
	}
	return re, n, nil
}

// expandedNodes is a conservative bound on the compiled program of a parsed pattern, before
// anything is compiled: one node per literal rune and per other leaf (empty-width ops included),
// one more per alternation, capture and repeat wrapper, and a counted repetition's body times
// its expanded count; saturating past the cap.
func expandedNodes(re *syntax.Regexp) int {
	const over = maxRegexNodes + 1
	subs := 0
	for _, s := range re.Sub {
		subs += expandedNodes(s)
		if subs > maxRegexNodes {
			return over
		}
	}
	var n int
	switch re.Op {
	case syntax.OpLiteral:
		n = max(len(re.Rune), 1)
	case syntax.OpAlternate:
		n = subs + len(re.Sub) // a split per alternative
	case syntax.OpCapture, syntax.OpStar, syntax.OpPlus, syntax.OpQuest:
		n = subs + 1
	case syntax.OpRepeat:
		count := re.Max
		if count < 0 {
			count = re.Min + 1
		}
		count = max(count, 1)
		if subs > over/count {
			return over
		}
		n = count*subs + 1
	default:
		n = 1 + subs
	}
	return min(n, over)
}

// matchWork charges a match of a pattern of n nodes over an input as steps: (len + 1) × n /
// 1024, before it runs.
func matchWork(c *Call, input string, n int) error {
	return c.Step((len(input)+1)*n/matchPerStep + 1)
}

// fnMatch is match pattern text.
func fnMatch(c *Call, args []any) (any, error) {
	p, s, ok := str2(args)
	if !ok {
		return nil, errExec
	}
	re, n, err := compile(c, p)
	if err != nil {
		return nil, err
	}
	if err := matchWork(c, s, n); err != nil {
		return nil, err
	}
	m := re.MatchString(s)
	if err := c.Check(); err != nil {
		return nil, err
	}
	return m, nil
}

// fnReReplaceAll is reReplaceAll pattern replacement text: the worst case is charged first.
func fnReReplaceAll(c *Call, args []any) (any, error) {
	if len(args) != 3 {
		return nil, errExec
	}
	p, ok1 := args[0].(string)
	repl, ok2 := args[1].(string)
	s, ok3 := args[2].(string)
	if !ok1 || !ok2 || !ok3 {
		return nil, errExec
	}
	worst := len(s) + (len(s)+1)*len(repl)
	if len(repl) > 0 && (len(s)+1) > c.lim.Value/len(repl) {
		return nil, c.fail(CodeMemory)
	}
	if err := c.Value(worst); err != nil {
		return nil, err
	}
	if err := c.Alloc(worst); err != nil {
		return nil, err
	}
	re, n, err := compile(c, p)
	if err != nil {
		return nil, err
	}
	if err := matchWork(c, s, n); err != nil {
		return nil, err
	}
	out := re.ReplaceAllString(s, repl)
	if err := c.Check(); err != nil {
		return nil, err
	}
	return out, nil
}

// fnToDate is toDate layout text, parsed in UTC whatever the process's zone.
func fnToDate(c *Call, args []any) (any, error) {
	layout, s, ok := str2(args)
	if !ok {
		return nil, errExec
	}
	if err := c.Alloc(len(s) + 64); err != nil {
		return nil, err
	}
	t, err := time.ParseInLocation(layout, s, time.UTC)
	if err != nil {
		return nil, errExec
	}
	return t, nil
}
