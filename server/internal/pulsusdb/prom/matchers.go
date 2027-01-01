package prom

import (
	"crypto/sha256"
	"io"
	"regexp"
	"regexp/syntax"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"unicode/utf8"

	"github.com/prometheus/prometheus/model/labels"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

// Bounds of the matchers a page sends (T07-036).
const (
	maxMatchers      = 50
	MaxLabelBytes    = 256       // of a label's name, and of a value
	maxPatternBytes  = 4096      // several values together are one pattern
	maxSelectorBytes = 16 * 1024 // of all of them: some reads send them in an address
	maxPatternCost   = 20_000    // of all patterns, by costOf: a few milliseconds
)

// Matcher is one matcher of a selector: Op is =, !=, =~ or !~, Value the text it compares with, unquoted.
type Matcher struct {
	Label string `json:"label"`
	Op    string `json:"op"`
	Value string `json:"value"`
}

var patternsCompiled atomic.Int64

// PatternsCompiled is how many patterns of matchers were worked out so far, for the tests of what a request costs.
func PatternsCompiled() int64 { return patternsCompiled.Load() }

func (m Matcher) compiled() (*labels.Matcher, bool) {
	t := slices.Index([]string{"=", "!=", "=~", "!~"}, m.Op)
	if t < 0 {
		return nil, false
	}
	if t >= 2 {
		patternsCompiled.Add(1)
	}
	c, err := labels.NewMatcher([]labels.MatchType{labels.MatchEqual, labels.MatchNotEqual, labels.MatchRegexp, labels.MatchNotRegexp}[t], m.Label, m.Value)
	return c, err == nil
}

// Matchers are the checked matchers of a request and its filters, written out and worked out once, so that a selector for
// each of many labels costs nothing dear. They aren't changed once made.
type Matchers struct {
	each []written
	key  string
}

type written struct {
	label, text string
	narrows     bool // a series without the label doesn't match
	on          string
	test        *labels.Matcher
}

// Test is a matcher for series that are in memory. Own is false for a filter, which holds for the label's own values too.
type Test struct {
	Label   string
	Own     bool
	Matches func(value string) bool // of no label: ""
}

// Tests are all matchers and filters, by the rules of the language. They were worked out with the request, so asking for them
// costs nothing.
func (ms *Matchers) Tests() []Test {
	out := make([]Test, len(ms.each))
	for i, w := range ms.each {
		out[i] = Test{w.on, w.label != "", w.test.Matches}
	}
	return out
}

func writeMatcher(m Matcher, narrows bool) written {
	var b strings.Builder
	if plainLabel(m.Label) {
		b.WriteString(m.Label)
	} else {
		b.WriteByte('"')
		writeQuoted(&b, m.Label, '"')
		b.WriteByte('"')
	}
	b.WriteString(m.Op + `"`)
	writeQuoted(&b, m.Value, '"')
	b.WriteByte('"')
	return written{label: m.Label, text: b.String(), narrows: narrows, on: m.Label}
}

func matchersOf(each []written) *Matchers {
	h := sha256.New()
	for _, w := range each {
		_, _ = io.WriteString(h, strconv.Itoa(len(w.text))+" "+w.text)
	}
	return &Matchers{each, string(h.Sum(nil))}
}

// ReadMatchers checks ms and filters; the error names the first that is wrong by its place in the body. It never carries
// a name or a value.
func ReadMatchers(ms []Matcher, filters []labelfilter.Filter) (*Matchers, *PlanError) {
	if len(ms) > maxMatchers {
		return nil, inputError("/matchers", "field.range", "at most 50 matchers")
	}
	size, cost := 0, 0
	for i, m := range ms {
		at := "/matchers/" + strconv.Itoa(i)
		size += len(m.Label) + len(m.Value)
		switch pattern := m.Op == "=~" || m.Op == "!~"; {
		case m.Label == "" || len(m.Label) > MaxLabelBytes || !utf8.ValidString(m.Label):
			return nil, inputError(at+"/label", "field.range", "a label must be 1 to 256 bytes")
		case !pattern && m.Op != "=" && m.Op != "!=":
			return nil, inputError(at+"/op", "field.range", "op must be =, !=, =~ or !~")
		case !utf8.ValidString(m.Value), !pattern && len(m.Value) > MaxLabelBytes, len(m.Value) > maxPatternBytes:
			return nil, inputError(at+"/value", "field.range", "a value must be at most 256 bytes, a pattern 4096")
		case size > maxSelectorBytes:
			return nil, inputError("/matchers", "field.range", "the matchers must be at most 16384 bytes together")
		case pattern:
			re, err := syntax.Parse(m.Value, syntax.Perl)
			if err != nil {
				return nil, inputError(at+"/value", "query.invalid", "the pattern can't be read")
			}
			if cost += costOf(re); cost > maxPatternCost {
				return nil, inputError(at+"/value", "field.range", "the pattern takes too much work: repeat less in it")
			}
		}
	}
	each := make([]written, 0, len(ms)+len(filters))
	for i, m := range ms {
		c, ok := m.compiled()
		if !ok {
			return nil, inputError("/matchers/"+strconv.Itoa(i)+"/value", "query.invalid", "the pattern can't be read")
		}
		w := writeMatcher(m, !c.Matches(""))
		w.test = c
		each = append(each, w)
	}
	if p := labelfilter.Check(filters); p != nil {
		return nil, filterError(p)
	}
	for _, f := range filters { // a filter has a value, always. It isn't one of the label's own matchers: Without leaves it
		w := writeMatcher(Matcher{f.Name, "=", f.Value}, true)
		w.label, w.test = "", labels.MustNewMatcher(labels.MatchEqual, f.Name, f.Value)
		each = append(each, w)
	}
	return matchersOf(each), nil
}

// costOf is about how many steps the program of a pattern has: a repetition writes its part out so often.
func costOf(re *syntax.Regexp) int {
	n := 1 + len(re.Rune)/8
	if re.Op == syntax.OpLiteral {
		n = len(re.Rune)
	}
	for _, sub := range re.Sub {
		n += costOf(sub)
		if n > maxPatternCost { // no product below gets too large for an int
			return n
		}
	}
	if re.Op == syntax.OpRepeat {
		n *= max(re.Max, re.Min+1)
	}
	return n
}

// Key is the same for the same matchers only.
func (ms *Matchers) Key() string { return ms.key }

// Without are those that aren't about label; the filters stay.
func (ms *Matchers) Without(label string) *Matchers {
	own := func(w written) bool { return w.label == label }
	if !slices.ContainsFunc(ms.each, own) {
		return ms
	}
	return matchersOf(slices.DeleteFunc(slices.Clone(ms.each), own))
}

// Selector is the selector of ms and of more, whose values are matched as they are (=) or by ContainsPattern. The
// language refuses one that would match a series without any of its labels, such as {x!="a"}; then it asks for the label
// present too, which costs the least where that is the label whose values are read. It is empty when there is nothing to
// match.
func (ms *Matchers) Selector(present string, more ...Matcher) string {
	each := ms.each
	for _, m := range more {
		each = append(each[:len(each):len(each)], writeMatcher(m, m.Value != ""))
	}
	if len(each) == 0 {
		return ""
	}
	var b strings.Builder
	narrows := false
	for i, w := range each {
		b.WriteByte("{,"[min(i, 1)])
		b.WriteString(w.text)
		narrows = narrows || w.narrows
	}
	if !narrows {
		b.WriteString("," + writeMatcher(Matcher{present, "!=", ""}, true).text)
	}
	b.WriteByte('}')
	return b.String()
}

func plainLabel(n string) bool {
	for i := range len(n) {
		if !isNameByte(n[i]) || i == 0 && !isNameStart(n[i]) {
			return false
		}
	}
	return n != ""
}

// ContainsPattern is the pattern of the values that have text in them, in any case; the signs of text are plain.
func ContainsPattern(text string) string { return `(?i).*` + regexp.QuoteMeta(text) + `.*` }

// BeginsPattern is the pattern of those that begin with text.
func BeginsPattern(text string) string { return `(?i)` + regexp.QuoteMeta(text) + `.*` }
