package traces

import (
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// What the lists of the find page are made of (T06-031): the `{ … }` of a query, asked again with other stages. Everything here
// is pure.

// Steps are the steps that a planned query is about: its `{ … }`, without the stages that only make something of them.
type Steps struct {
	text  string // of the planned query from the first '{' to the last '}'
	at    int    // where that begins in the planned text
	inner string // between the braces of the only one; "" when there are several
	sets  int
	made  bool // text isn't as it stands in the planned text
}

// harmless are the stages that choose no steps: what is left without them finds the same.
var harmless = append([]string{"select", "topk", "bottomk", "with"}, metricFuncs...)

// StepsOf reads what steps a planned query is about. One that chooses them by hand, with an operator between steps, brackets
// around `{ … }` or a stage such as `count() > 2`, is refused with `traces.by_hand`: nothing else can be asked of its steps.
func StepsOf(p Planned) (Steps, *PlanError) {
	refused := inputError("/query", "traces.by_hand", "this query chooses its steps by more than { … }, so it can be searched only")
	text := p.Query[:p.filtered]
	i := skipSpace(text, 0)
	s := Steps{at: i}
	end := i
	for {
		if i >= len(text) || text[i] != '{' {
			return Steps{}, refused
		}
		one, ok := readSteps(text, i)
		if !ok {
			return Steps{}, refused
		}
		s.sets++
		s.inner = text[one.from+1 : one.to]
		end = one.to + 1
		i = skipSpace(text, end)
		if !strings.HasPrefix(text[i:], "&&") {
			break
		}
		i = skipSpace(text, i+2)
	}
	if s.sets > 1 {
		s.inner = ""
	}
	s.text = text[s.at:end]
	if !stagesOnly(text[i:]) {
		return Steps{}, refused
	}
	return s, nil
}

// stagesOnly reports whether text is nothing but harmless stages.
func stagesOnly(text string) bool {
	depth, counted := 0, false
	for i := skipSpace(text, 0); i < len(text); {
		c := text[i]
		switch {
		case depth > 0 && (c == '"' || c == '`'):
			i = skipString(text, i)
			continue
		case c == '(':
			depth++
		case c == ')':
			depth--
		case depth > 0:
		case strings.HasPrefix(text[i:], "||"), strings.HasPrefix(text[i:], "&&"), strings.HasPrefix(text[i:], ">>"), c == '{':
			return false
		case c == '|':
			name := call(text, i+1)
			if !slices.Contains(harmless, name) {
				return false
			}
			counted = counted || slices.Contains(metricFuncs, name)
			i = skipSpace(text, i+1) + len(name)
			continue
		case !counted && !isSpace(c) && call(text, i) != "with":
			return false
		case isNameStart(c):
			for i < len(text) && isNameByte(text[i]) {
				i++
			}
			continue
		}
		i++
	}
	return depth == 0
}

// without is text without its white space.
func without(text string) string {
	b := make([]byte, 0, len(text))
	for i := range len(text) {
		if !isSpace(text[i]) {
			b = append(b, text[i])
		}
	}
	return string(b)
}

func skipSpace(text string, i int) int {
	for i < len(text) && isSpace(text[i]) {
		i++
	}
	return i
}

// Narrow reports whether the one `{ … }` has a condition, so that a request may have steps that don't meet it.
func (s Steps) Narrow() bool { return len(conjuncts(s.inner)) > 0 }

// Several reports whether the steps are those of two or more `{ … }` in one request, which can be searched, not counted.
func (s Steps) Several() bool { return s.sets > 1 }

// Countable is the refusal of numbers about several `{ … }`; nil when there is one.
func (s Steps) Countable() *PlanError {
	if s.Several() {
		return inputError("/query", "traces.two_steps", "a query about two steps of one request can be searched, not counted")
	}
	return nil
}

// Asked is a text for the source that begins with a part of the user's.
type Asked struct {
	Query string
	// The part of the planned text from `from` on, n bytes long, stands in Query at at.
	at, from, n int
}

// InPlan is the place in the planned text of a place in what was asked; false for one in what was added.
func (a Asked) InPlan(sentByte int) (int, bool) {
	if sentByte < a.at || sentByte >= a.at+a.n {
		return 0, false
	}
	return a.from + sentByte - a.at, true
}

// Then are the steps with stages behind them, which begin with `|` or are "".
func (s Steps) Then(stages string) Asked {
	if stages != "" {
		stages = " " + stages
	}
	a := Asked{Query: s.text + stages, from: s.at, n: len(s.text)}
	if s.made {
		a.n = 0
	}
	return a
}

// With are those of the steps, of one `{ … }`, that also meet more, with stages behind them.
func (s Steps) With(more, stages string) Asked {
	if strings.TrimSpace(s.inner) == "" {
		s.text, s.made = "{ "+more+" }", true
		return s.Then(stages)
	}
	a := Asked{at: len("{ ("), from: s.at + 1, n: len(s.inner)}
	if s.made {
		a.n = 0
	}
	a.Query = "{ (" + s.inner + ") && " + more + " }"
	if stages != "" {
		a.Query += " " + stages
	}
	return a
}

// first is the condition that finds the first step of each request, without its spaces.
const first = "nestedSetParent<0"

// AllSteps are the steps of one `{ … }` without the condition that takes only the first of each request; false when it doesn't
// stand there as one that must hold.
func (s Steps) AllSteps() (Steps, bool) {
	var kept []string
	found := false
	for _, c := range conjuncts(s.inner) {
		if without(c) == first {
			found = true
			continue
		}
		kept = append(kept, c)
	}
	if !found || s.sets != 1 {
		return s, false
	}
	s.inner = strings.Join(kept, " && ")
	s.text, s.made = "{ "+s.inner+" }", true
	return s, true
}

// literal is a value without quotes: a number, maybe with a unit, or a word of the language. Any other word is a name.
const literal = `-?[0-9.]+[a-zµ]*|nil|true|false|unset|ok|error|unspecified|internal|server|client|producer|consumer`

// Without are the steps of one `{ … }` without the conditions that are about a alone, its alternatives too. One after `!` stays, and so does one
// without the scope, which may be about another attribute.
func (s Steps) Without(a Attribute) Steps {
	names := []string{a.Text(), a.Tag()}
	if a.Scope == "" {
		names[1] = "span:" + a.Key
	}
	name := `(` + regexp.QuoteMeta(names[0]) + `|` + regexp.QuoteMeta(names[1]) + `)`
	const op, value = `\s*[=!<>~]+\s*`, "(\"([^\"\\\\]|\\\\.)*\"|`[^`]*`|" + literal + ")"
	one := `(` + name + op + value + `|` + value + op + name + `)`
	own := regexp.MustCompile(`^\s*` + one + `(\s*(\|\||&&)\s*` + one + `)*\s*$`)
	all := conjuncts(s.inner)
	kept := slices.DeleteFunc(slices.Clone(all), func(c string) bool { return own.MatchString(unbracketed(c)) })
	if len(kept) < len(all) {
		s.inner = strings.Join(kept, " && ")
		s.text, s.made = "{ "+s.inner+" }", true
	}
	return s
}

// TookCall is the condition for steps that took a call from elsewhere or began a request, as far as a step says so itself: what
// tracefacts.Tree.Took tells of a step that was read.
const TookCall = "(kind = server || kind = consumer || nestedSetParent < 0)"

// ofTrace is what a query can ask of a whole trace: each of its steps has the same.
var ofTrace = []string{"trace:id", "trace:duration", "traceDuration", "trace:rootName", "rootName", "true"}

// Whole reports whether the steps, of one `{ … }`, are all steps of their traces, whatever these hold: it has no condition, or only such as are about
// the trace. Of any other, such as one about a resource, no reading of some traces can prove it for the rest.
func (s Steps) Whole() bool {
	for _, c := range conjuncts(s.inner) {
		for i := 0; i < len(c); {
			switch {
			case c[i] == '"' || c[i] == '`':
				i = skipString(c, i)
			case isNameByte(c[i]) || c[i] == '.': // a name, a number with its unit, or an attribute
				from := i
				for i < len(c) && (isNameByte(c[i]) || c[i] == '.' || c[i] == ':') {
					i++
				}
				if word := c[from:i]; (word[0] < '0' || word[0] > '9') && !slices.Contains(ofTrace, word) {
					return false
				}
			default:
				i++
			}
		}
	}
	return s.sets == 1
}

// conjuncts are the conditions of a `{ … }` that must all hold; a part with `||` is one of them, in its brackets.
func conjuncts(text string) []string {
	text = strings.TrimSpace(text)
	var out []string
	depth, from := 0, 0
	whole := strings.HasPrefix(text, "(") // the brackets at both ends belong together
	for i := 0; i < len(text); {
		switch c := text[i]; {
		case c == '"' || c == '`':
			i = skipString(text, i)
			continue
		case c == '(':
			depth++
		case c == ')':
			depth--
			whole = whole && (depth > 0 || i == len(text)-1)
		case depth == 0 && strings.HasPrefix(text[i:], "||"):
			return []string{"(" + text + ")"}
		case depth == 0 && strings.HasPrefix(text[i:], "&&"):
			out = append(out, text[from:i])
			i += 2
			from = i
			continue
		}
		i++
	}
	if len(out) == 0 {
		if whole {
			return conjuncts(text[1 : len(text)-1])
		}
		if text == "" {
			return nil
		}
		return []string{text}
	}
	var all []string
	for _, c := range append(out, text[from:]) {
		all = append(all, conjuncts(c)...)
	}
	return all
}

// plainKey is a key that every reader of the language takes without quotes.
var plainKey = regexp.MustCompile(`^[A-Za-z_][0-9A-Za-z_]*(\.[0-9A-Za-z_]+)*$`)

// Text is the attribute as a query has it.
func (a Attribute) Text() string {
	if a.Scope == "" {
		return a.Key
	}
	if plainKey.MatchString(a.Key) {
		return SourceScope(a.Scope) + "." + a.Key
	}
	return SourceScope(a.Scope) + "." + quoted(a.Key)
}

// Contains is the condition for steps that have a text in the attribute, in any case. A number never meets it.
func (a Attribute) Contains(text string) string {
	return a.Text() + " =~ " + quoted("(?is).*"+regexp.QuoteMeta(text)+".*")
}

var (
	wholeNumber = regexp.MustCompile(`^-?(0|[1-9][0-9]*)$`)
	anyNumber   = regexp.MustCompile(`^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$`)
	noNumber    = regexp.MustCompile(`(?i)^([+-]?inf(inity)?|nan)$`) // of numbers, but no query can name it
)

// bare is how a query has the number, or the yes or no, that is written as text; "": it is neither. The language has no exponents.
func bare(text string) string {
	if text == "true" || text == "false" {
		return text
	}
	if !anyNumber.MatchString(text) {
		return ""
	}
	if wholeNumber.MatchString(text) {
		if _, err := strconv.ParseInt(text, 10, 64); err != nil { // no whole number is that large
			return text + ".0"
		}
		return text
	}
	if !strings.ContainsAny(text, "eE") {
		return text
	}
	n, err := strconv.ParseFloat(text, 64)
	if err != nil {
		return ""
	}
	return strconv.FormatFloat(n, 'f', -1, 64)
}

// SameNumber reports whether two texts are one number with a fraction.
func SameNumber(a, b string) bool {
	if !anyNumber.MatchString(a) || !anyNumber.MatchString(b) {
		return false
	}
	x, xe := strconv.ParseFloat(a, 64)
	y, ye := strconv.ParseFloat(b, 64)
	return xe == nil && ye == nil && x == y
}

// OneOf is the condition for steps that have one of texts in the attribute, as text or as a number. sure: nothing else may be written so.
func (a Attribute) OneOf(texts []string) (condition string, sure bool) {
	var is []string
	sure = true
	for _, t := range texts {
		is = append(is, a.Text()+" = "+quoted(t))
		if b := bare(t); a.Scope != "" && b != "" {
			is = append(is, a.Text()+" = "+b)
		}
		sure = sure && (a.Scope == "" || !noNumber.MatchString(t))
	}
	return "(" + strings.Join(is, " || ") + ")", sure
}

// unbracketed is text without the brackets outside its strings.
func unbracketed(text string) string {
	b := make([]byte, 0, len(text))
	for i := 0; i < len(text); {
		from := i
		if text[i] == '"' || text[i] == '`' {
			i = skipString(text, i)
			b = append(b, text[from:i]...)
			continue
		}
		if i++; text[from] != '(' && text[from] != ')' {
			b = append(b, text[from])
		}
	}
	return string(b)
}

func quoted(text string) string {
	var b strings.Builder
	b.WriteByte('"')
	writeDQ(&b, text)
	b.WriteByte('"')
	return b.String()
}

// Named reports whether label is how the source calls the attribute in an answer.
func (a Attribute) Named(label string) bool { return label == a.Tag() || label == a.Text() }

// Texts joins attributes as an argument of `by` and `select`.
func Texts(as []Attribute) string {
	out := make([]string, len(as))
	for i, a := range as {
		out[i] = a.Text()
	}
	return strings.Join(out, ", ")
}

// Duration writes ns as TraceQL has it, exactly.
func Duration(ns int64) string {
	for _, u := range []struct {
		d    time.Duration
		unit string
	}{{time.Second, "s"}, {time.Millisecond, "ms"}, {time.Microsecond, "us"}} {
		if ns%int64(u.d) == 0 {
			return strconv.FormatInt(ns/int64(u.d), 10) + u.unit
		}
	}
	return strconv.FormatInt(ns, 10) + "ns"
}

// OfIDs asks for all steps of the traces ids with what every step has and the attributes as.
func OfIDs(ids []string, as []Attribute) string {
	stage := "span:parentID, name, kind, status"
	for _, a := range as {
		if a.Scope != "" {
			stage += ", " + a.Text()
		}
	}
	return `{ trace:id =~ "` + strings.Join(ids, "|") + `" } | select(` + stage + ")"
}

// SendersOf asks what steps that send have, and what the others of the traces ids: for each attribute the most frequent values of both.
func SendersOf(ids []string, values int) string {
	return `{ trace:id =~ "` + strings.Join(ids, "|") + `" } | compare({ kind = client || kind = producer }, ` + strconv.Itoa(values) + ")"
}

// IDsPerRead is how many ids, at most most, fit in a query of OfIDs with the attributes as; 0 when not one does.
func IDsPerRead(as []Attribute, most int) int {
	const id = 32 + len("%7C")
	free := MaxEncodedBytes - len(url.QueryEscape(OfIDs(nil, as)))
	return max(0, min(most, free/id))
}
