package tracegen

import (
	"fmt"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// A small reader of TraceQL: what the server and the pages ask, and no more. What isn't made up is refused
// with a text that says so, never answered wrongly.

// step is a step with its trace, as a query sees it.
type step struct {
	*Span
	trace         string
	first         *Span
	tStart, tEnd  int64
	nestedIsFirst bool
}

// value of a field: a string, an int64, a float64, a bool, a time.Duration or a keyword; nil is none.
type (
	keyword string
	field   struct{ scope, key string } // scope "" is what every step has
	cond    func(*step) bool
)

// noParent is how the source writes that a step has no parent (asked on 2026-12-31).
const noParent = "0000000000000000"

var kindNames = []keyword{"unspecified", "internal", "server", "client", "producer", "consumer"}
var statusNames = []keyword{"unset", "ok", "error"}

func (f field) of(s *step) any {
	switch f.scope {
	case "resource":
		if s.Res == nil {
			return nil
		}
		return find(s.Res.Attrs, f.key)
	case "span":
		return find(s.Attrs, f.key)
	case "any":
		if v := find(s.Attrs, f.key); v != nil || s.Res == nil {
			return v
		}
		return find(s.Res.Attrs, f.key)
	case "event":
		for _, e := range s.Events {
			if v := find(e.Attrs, f.key); v != nil {
				return v
			}
		}
		return nil
	case "instrumentation":
		return nil
	}
	switch f.key {
	case "name":
		return s.Name
	case "kind":
		return kindNames[s.Kind]
	case "status":
		return statusNames[s.Status]
	case "statusMessage":
		return s.Message
	case "duration":
		return time.Duration(max(0, s.End-s.Start))
	case "trace:duration":
		return time.Duration(s.tEnd - s.tStart)
	case "trace:id":
		return s.trace
	case "span:id":
		return s.ID
	case "span:parentID":
		if s.Parent == "" {
			return noParent
		}
		return s.Parent
	case "rootName":
		return s.first.Name
	case "nestedSetParent": // only its sign is made up
		if s.nestedIsFirst {
			return int64(-1)
		}
		return int64(1)
	}
	return nil
}

func find(attrs []Attr, key string) any {
	for _, a := range attrs {
		if a.Key == key {
			return a.Value
		}
	}
	return nil
}

// String is the field as labels and tags name it.
func (f field) String() string {
	switch f.scope {
	case "":
		return f.key
	case "any":
		return "." + f.key
	}
	return f.scope + "." + f.key
}

var intrinsics = map[string]string{"name": "name", "span:name": "name", "kind": "kind", "span:kind": "kind",
	"status": "status", "span:status": "status", "statusMessage": "statusMessage", "span:statusMessage": "statusMessage",
	"duration": "duration", "span:duration": "duration", "trace:duration": "trace:duration", "traceDuration": "trace:duration",
	"trace:id": "trace:id", "span:id": "span:id", "span:parentID": "span:parentID", "rootName": "rootName",
	"trace:rootName": "rootName", "nestedSetParent": "nestedSetParent"}

// query is what was read: groups of conditions, all of which a trace must meet, then what is made of the steps.
type query struct {
	sets   []cond
	fields []field   // select
	fn     string    // "" is a search
	of     field     // what fn measures
	qs     []float64 // quantiles
	by     []field
	top    int  // topk > 0, bottomk < 0
	sel    cond // compare: the selection
	most   int  // compare: values of an attribute
	selTo  [2]int64
	ids    []func(string) bool // each comparison of trace:id with a text
}

// found are the steps that meet one of the sets, in a trace that meets each of them; else none.
func (q *query) found(steps []*step) []*step {
	is, all := make([]bool, len(steps)), []*step(nil)
	for _, set := range q.sets {
		none := true
		for i, s := range steps {
			if set(s) {
				is[i], none = true, false
			}
		}
		if none {
			return nil
		}
	}
	for i, s := range steps {
		if is[i] {
			all = append(all, s)
		}
	}
	return all
}

type parser struct {
	src  string
	toks []string
	at   int
	ids  []func(string) bool
}

var token = regexp.MustCompile("\"(?:[^\"\\\\\n]|\\\\.)*\"|`[^`]*`|\\d*\\.?\\d+(?:ns|us|µs|ms|s|m|h)(?:\\d+(?:ns|us|µs|ms|s|m|h))*|-?\\d+(?:\\.\\d+)?|-?\\.\\d+|(?:resource|span|event|scope|link|instrumentation)?\\.(?:\"(?:[^\"\\\\\n]|\\\\.)*\"|[A-Za-z_][\\w.\\-/]*)|[A-Za-z_][\\w:]*|&&|\\|\\||>>|=~|!~|!=|>=|<=|[{}()|=<>,~!]")

func parse(src string) (*query, error) {
	p := &parser{src: src}
	rest := src
	for rest = strings.TrimSpace(rest); rest != ""; rest = strings.TrimSpace(rest) {
		m := token.FindStringIndex(rest)
		if m == nil || m[0] != 0 {
			return nil, fmt.Errorf("unexpected input at byte %d", len(src)-len(rest))
		}
		p.toks = append(p.toks, rest[:m[1]])
		rest = rest[m[1]:]
	}
	q := &query{}
	defer func() { q.ids = p.ids }()
	for {
		c, err := p.set()
		if err != nil {
			return nil, err
		}
		q.sets = append(q.sets, c)
		if !p.take("&&") {
			break
		}
	}
	for p.take("|") {
		if err := p.stage(q); err != nil {
			return nil, err
		}
	}
	if p.at < len(p.toks) {
		return nil, fmt.Errorf("%q isn't made up in this source", p.peek())
	}
	if len(q.sets) > 1 && q.fn != "" {
		return nil, fmt.Errorf("type mismatch: a metrics query takes one { ... }")
	}
	return q, nil
}

func (p *parser) peek() string {
	if p.at < len(p.toks) {
		return p.toks[p.at]
	}
	return "the end"
}

func (p *parser) take(t string) bool {
	if p.at < len(p.toks) && p.toks[p.at] == t {
		p.at++
		return true
	}
	return false
}

func (p *parser) want(t string) error {
	if !p.take(t) {
		return fmt.Errorf("expected %q, not %q", t, p.peek())
	}
	return nil
}

// set reads `{ … }`.
func (p *parser) set() (cond, error) {
	if err := p.want("{"); err != nil {
		return nil, err
	}
	if p.take("}") {
		return func(*step) bool { return true }, nil
	}
	c, err := p.or()
	if err != nil {
		return nil, err
	}
	return c, p.want("}")
}

func (p *parser) or() (cond, error) {
	l, err := p.and()
	for err == nil && p.take("||") {
		a := l
		var b cond
		b, err = p.and()
		l = func(s *step) bool { return a(s) || b(s) }
	}
	return l, err
}

func (p *parser) and() (cond, error) {
	l, err := p.one()
	for err == nil && p.take("&&") {
		a := l
		var b cond
		b, err = p.one()
		l = func(s *step) bool { return a(s) && b(s) }
	}
	return l, err
}

func (p *parser) one() (cond, error) {
	if p.take("(") {
		c, err := p.or()
		if err != nil {
			return nil, err
		}
		return c, p.want(")")
	}
	if p.take("true") {
		return func(*step) bool { return true }, nil
	}
	f, err := p.field()
	if err != nil {
		return nil, err
	}
	op := p.peek()
	switch op {
	case "=", "!=", "=~", "!~", ">", ">=", "<", "<=":
		p.at++
	default:
		return nil, fmt.Errorf("expected a comparison after %s, not %q", f, op)
	}
	v, err := p.value()
	if err != nil {
		return nil, err
	}
	c, err := compareWith(f, op, v)
	if err == nil && f == (field{key: "trace:id"}) && (op == "=" || op == "=~") {
		p.ids = append(p.ids, func(id string) bool { return c(&step{trace: id}) })
	}
	return c, err
}

func (p *parser) field() (field, error) {
	t := p.peek()
	p.at++
	if n, ok := intrinsics[t]; ok {
		return field{key: n}, nil
	}
	scope, key, ok := strings.Cut(t, ".")
	if !ok {
		return field{}, fmt.Errorf("unexpected %q: expected an intrinsic (name, duration, status, kind) or a scoped attribute", t)
	}
	if u, err := strconv.Unquote(key); err == nil {
		key = u
	}
	switch scope {
	case "":
		scope = "any"
	case "resource", "span", "event":
	case "instrumentation": // no made-up step has attributes there, so nothing is found
	case "scope": // the source's own words (asked on 2026-12-31)
		return field{}, fmt.Errorf("unexpected identifier \"scope\" at byte %d: expected an intrinsic (name, duration, status, kind) or a scoped attribute (span., resource., or the unscoped . form)", strings.Index(p.src, t))
	default:
		return field{}, fmt.Errorf("%s isn't made up in this source: no step has attributes there", t)
	}
	return field{scope, key}, nil
}

func (p *parser) value() (any, error) {
	t := p.peek()
	p.at++
	if t[0] == '"' || t[0] == '`' {
		return strconv.Unquote(t)
	}
	switch t {
	case "true", "false":
		return t == "true", nil
	case "nil":
		return nil, nil //nolint:nilnil // nil is the value
	case "error", "ok", "unset", "server", "client", "internal", "producer", "consumer", "unspecified":
		return keyword(t), nil
	}
	if n, err := strconv.ParseInt(t, 10, 64); err == nil {
		return n, nil
	}
	if n, err := strconv.ParseFloat(t, 64); err == nil {
		return n, nil
	}
	if d, err := time.ParseDuration(t); err == nil {
		return d, nil
	}
	return nil, fmt.Errorf("expected a value, not %q", t)
}

// fits says why f can't be compared with v by op; "" when it can. What every step has is of one type; an attribute
// may be a text, a number or a boolean.
func (f field) fits(op string, v any) string {
	_, text := v.(string)
	_, word := v.(keyword)
	_, isTime := v.(time.Duration)
	_, num := number(v)
	num = num && !isTime
	order := strings.ContainsAny(op, "<>")
	match := strings.Contains(op, "~")
	oneOf := func(names []keyword) string {
		if k, ok := v.(keyword); ok && !order && !match && slices.Contains(names, k) {
			return ""
		}
		return fmt.Sprintf("%s is one of %v, without quotes, compared by = or !=", f, names)
	}
	switch {
	case f.scope == "" && f.key == "status":
		return oneOf(statusNames)
	case f.scope == "" && f.key == "kind":
		return oneOf(kindNames)
	case match && !text:
		return "a regular expression is a text in quotes"
	case f.scope == "" && strings.HasSuffix(strings.ToLower(f.key), "duration"):
		if !isTime {
			return f.String() + " is a time such as 5ms, without quotes"
		}
	case f.scope == "" && f.key == "nestedSetParent":
		if !num {
			return f.String() + " is a number"
		}
	case f.scope == "":
		if !text || order {
			return f.String() + " is text in quotes, compared by =, !=, =~ or !~"
		}
	case word || isTime || order && !num:
		return fmt.Sprintf("%s can't be compared by %s with %v", f, op, v)
	}
	return ""
}

// compareWith is `f op v`; an attribute that isn't there meets only `= nil`, and one of another type nothing: `!= "x"` doesn't
// find a number (asked of the source on 2026-12-31). The client's tests have the same reader, so both change together.
func compareWith(f field, op string, v any) (cond, error) {
	if v == nil {
		if f.scope == "" {
			return nil, fmt.Errorf("invalid TraceQL query: %s %s nil is not valid: intrinsics cannot be nil", f, op)
		}
		if op != "=" && op != "!=" {
			return nil, fmt.Errorf("invalid TraceQL query: nil is compared by = or !=")
		}
		return func(s *step) bool { return (f.of(s) == nil) == (op == "=") }, nil
	}
	if why := f.fits(op, v); why != "" {
		return nil, fmt.Errorf("type mismatch: %s", why)
	}
	if op == "=~" || op == "!~" {
		text, ok := v.(string)
		re, err := regexp.Compile("^(?:" + text + ")$")
		if !ok || err != nil {
			return nil, fmt.Errorf("invalid regular expression")
		}
		return func(s *step) bool {
			x, ok := f.of(s).(string)
			return ok && re.MatchString(x) == (op == "=~")
		}, nil
	}
	return func(s *step) bool {
		x := f.of(s)
		if a, ok := number(x); ok {
			if b, ok := number(v); ok {
				switch op {
				case "=":
					return a == b
				case "!=":
					return a != b
				case ">":
					return a > b
				case ">=":
					return a >= b
				case "<":
					return a < b
				}
				return a <= b
			}
		}
		return reflect.TypeOf(x) == reflect.TypeOf(v) && (op == "=" && x == v || op == "!=" && x != v)
	}, nil
}

func number(v any) (float64, bool) {
	switch v := v.(type) {
	case int64:
		return float64(v), true
	case float64:
		return v, true
	case time.Duration:
		return float64(v), true
	}
	return 0, false
}

// stage reads what follows a `|`.
func (p *parser) stage(q *query) error {
	name := p.peek()
	p.at++
	if err := p.want("("); err != nil {
		return err
	}
	var err error
	switch {
	case name == "select" && q.fn == "":
		var more []field
		more, err = p.fields()
		q.fields = append(q.fields, more...)
		return err
	case (name == "topk" || name == "bottomk") && q.fn != "" && q.top == 0:
		n, err := strconv.Atoi(p.peek())
		if p.at++; err != nil || n < 1 {
			return fmt.Errorf("%s takes a whole number above 0", name)
		}
		if q.top = n; name == "bottomk" {
			q.top = -n
		}
		return p.want(")")
	case q.fn != "":
		return fmt.Errorf("type mismatch: a metrics query takes one metrics function stage and at most one topk()/bottomk() second stage")
	}
	q.fn = name
	switch name {
	case "rate", "count_over_time":
	case "compare":
		return p.compare(q)
	case "sum_over_time", "avg_over_time", "min_over_time", "max_over_time", "histogram_over_time", "quantile_over_time":
		if q.of, err = p.field(); err != nil {
			return err
		}
		if name == "histogram_over_time" && q.of.key == "trace:duration" {
			return fmt.Errorf("histogram_over_time does not take trace:duration")
		}
		for name == "quantile_over_time" && p.take(",") {
			n, err := strconv.ParseFloat(p.peek(), 64)
			if p.at++; err != nil || n < 0 || n > 1 {
				return fmt.Errorf("a quantile is between 0 and 1")
			}
			q.qs = append(q.qs, n)
		}
		if name == "quantile_over_time" && len(q.qs) == 0 {
			return fmt.Errorf("quantile_over_time takes a quantile, or several")
		}
	default:
		return fmt.Errorf("%q isn't made up in this source", name)
	}
	if err := p.want(")"); err != nil || !p.take("by") {
		return err
	}
	if err := p.want("("); err != nil {
		return err
	}
	q.by, err = p.fields()
	return err
}

// compare reads `{ … }[, most[, from, to]])`.
func (p *parser) compare(q *query) (err error) {
	if q.sel, err = p.set(); err != nil {
		return err
	}
	var n []int64
	for p.take(",") {
		v, err := strconv.ParseInt(p.peek(), 10, 64)
		if p.at++; err != nil {
			return fmt.Errorf("compare takes whole numbers after the selection")
		}
		n = append(n, v)
	}
	q.most = 10
	switch len(n) {
	case 3:
		q.selTo = [2]int64{n[1], n[2]}
		fallthrough
	case 1:
		q.most = int(n[0])
	case 0:
	default:
		return fmt.Errorf("compare takes a selection, how many values, and both ends of a time")
	}
	if q.most < 1 || q.most > maxSeries {
		return fmt.Errorf("compare takes a number of values above 0, at most %d", maxSeries)
	}
	if len(n) == 3 && n[1] >= n[2] {
		return fmt.Errorf("the beginning of the selection is before its end")
	}
	return p.want(")")
}

// fields reads `a, b)`.
func (p *parser) fields() ([]field, error) {
	var out []field
	for {
		f, err := p.field()
		if err != nil {
			return nil, err
		}
		out = append(out, f)
		if !p.take(",") {
			return out, p.want(")")
		}
	}
}
