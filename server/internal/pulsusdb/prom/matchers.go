package prom

import (
	"regexp"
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

// CheckMatchers checks ms; the error names the first that is wrong by its place in the body. It never carries a name
// or a value.
func CheckMatchers(ms []Matcher) *PlanError {
	if len(ms) > maxMatchers {
		return inputError("/matchers", "field.range", "at most 50 matchers")
	}
	size := 0
	for i, m := range ms {
		at := "/matchers/" + strconv.Itoa(i)
		size += len(m.Label) + len(m.Value)
		switch pattern := m.Op == "=~" || m.Op == "!~"; {
		case m.Label == "" || len(m.Label) > MaxLabelBytes || !utf8.ValidString(m.Label):
			return inputError(at+"/label", "field.range", "a label must be 1 to 256 bytes")
		case !pattern && m.Op != "=" && m.Op != "!=":
			return inputError(at+"/op", "field.range", "op must be =, !=, =~ or !~")
		case !utf8.ValidString(m.Value), !pattern && len(m.Value) > MaxLabelBytes, len(m.Value) > maxPatternBytes:
			return inputError(at+"/value", "field.range", "a value must be at most 256 bytes, a pattern 4096")
		}
		if _, ok := m.compiled(); !ok {
			return inputError(at+"/value", "query.invalid", "the pattern can't be read")
		}
	}
	if size > maxSelectorBytes {
		return inputError("/matchers", "field.range", "the matchers must be at most 16384 bytes together")
	}
	return nil
}

// Selector is the selector of ms and filters, which were checked. The language refuses one that would match a series
// without any of its labels, such as {x!="a"}; then it asks for the label present too, which costs the least where that is
// the label whose values are read. It is empty when there is nothing to match.
func Selector(ms []Matcher, filters []labelfilter.Filter, present string) string {
	if len(ms)+len(filters) == 0 {
		return ""
	}
	all := slices.Clone(ms)
	narrows := len(filters) > 0 // a filter has a value, always
	for _, m := range ms {
		c, ok := m.compiled()
		narrows = narrows || ok && !c.Matches("")
	}
	for _, f := range filters {
		all = append(all, Matcher{f.Name, "=", f.Value})
	}
	if !narrows {
		all = append(all, Matcher{present, "!=", ""})
	}
	var b strings.Builder
	b.WriteByte('{')
	for i, m := range all {
		if i > 0 {
			b.WriteByte(',')
		}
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
