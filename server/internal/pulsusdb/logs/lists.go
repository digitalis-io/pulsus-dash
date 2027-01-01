package logs

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// The queries behind the lists of labels, fields and values of log lines (T07-041).

// Matcher is a matcher of a selector, unquoted.
type Matcher struct{ Label, Op, Value string }

// Matchers are those of the first selector of text; false: one of them can't be read.
func Matchers(text string) ([]Matcher, bool) {
	at := strings.IndexByte(text, '{')
	if at < 0 {
		return nil, false
	}
	var out []Matcher
	ok := true
	s, _ := readSelector(text, at, func(m Matcher, good bool) {
		out = append(out, m)
		ok = ok && good && m.Label != ""
	})
	// What the reader passes over, such as a name without a value, isn't among them: then there are fewer than parts.
	parts, last := 0, byte(',')
	for i := at + 1; i < s.To-1; {
		c := text[i]
		if !isSelectorSpace(rune(c)) {
			if last == ',' && c != ',' {
				parts++
			}
			last = c
		}
		if c == '"' || c == '`' {
			_, _, i = readString(text, i)
		} else {
			i++
		}
	}
	return out, ok && closed(text, s) && parts == len(out)
}

// oneCondition is a stage that filters by one condition on a label: | name op value.
var oneCondition = regexp.MustCompile(`^\|\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:==|=~|!~|!=|>=|<=|=|>|<)\s*(?:"(?:[^"\\]|\\.)*"|` + "`[^`]*`" + `|ip\(\s*(?:"[^"]*"|` + "`[^`]*`" + `)\s*\)|[-+]?[0-9][0-9A-Za-zµ.]*)\s*`)

// StagesWithout is what follows the selector of a line query, without the filters that are about name alone. One that asks for something else
// too, as with "or", stays.
func StagesWithout(p Planned, name string) string {
	rest := p.Query
	if len(p.Class.Selectors) > 0 {
		rest = rest[p.Class.Selectors[0].To:]
	}
	var left []string
	from := 0
	keep := func(to int) {
		if x := strings.TrimFunc(rest[from:to], isSelectorSpace); x != "" {
			left = append(left, x)
		}
	}
	for i := 0; i < len(rest); {
		switch rest[i] {
		case '"', '`':
			_, _, i = readString(rest, i)
			continue
		case '|':
			m := oneCondition.FindStringSubmatchIndex(rest[i:])
			if m == nil || rest[i+m[2]:i+m[3]] != name {
				break
			}
			if end := i + m[1]; end == len(rest) || rest[end] == '|' || rest[end] == '!' { // nor does it go on
				keep(i)
				from, i = end, end
				continue
			}
		}
		i++
	}
	if from == 0 {
		return rest
	}
	if keep(len(rest)); len(left) == 0 {
		return ""
	}
	return " " + strings.Join(left, " ")
}

// CountLabel counts the lines of a selector and its stages by a label, of its top values; ok is false for one that no query can name, or too long a query.
func CountLabel(selector, stages, label string, top int, rangeMs int64) (query string, ok bool) {
	if strings.TrimFunc(stages, isSelectorSpace) != "" {
		stages += " | drop __error__, __error_details__ | keep " + label
	}
	q := "topk(" + strconv.Itoa(top) + ", sum by (" + label + ") (count_over_time(" + selector + stages + " [" + FormatDuration(rangeMs) + "])))"
	return q, validName(label) && len(q) <= MaxSentBytes
}

// Used are the labels that the selectors of a query name, and the values that they ask for by name, each once.
func Used(text string) (labels []string, values [][2]string) {
	for _, s := range Classify(text).Selectors {
		readSelector(text, s.From, func(m Matcher, ok bool) {
			if validName(m.Label) && !slices.Contains(labels, m.Label) {
				labels = append(labels, m.Label)
			}
			if v := [2]string{m.Label, m.Value}; ok && validName(m.Label) && m.Op == "=" && m.Value != "" && !strings.Contains(m.Value, "$") && !slices.Contains(values, v) {
				values = append(values, v)
			}
		})
	}
	return labels, values
}

// CountParsed counts the lines that the first parser of some stages gets, without running it; ok is false where there is none.
func CountParsed(selector, stages string, rangeMs int64) (query string, ok bool) {
	for i := 0; i < len(stages); {
		switch stages[i] {
		case '"', '`':
			_, _, i = readString(stages, i)
			continue
		case '|':
			if aParser.MatchString(stages[i:]) && !oneCondition.MatchString(stages[i:]) {
				return "sum(count_over_time(" + selector + strings.TrimRightFunc(stages[:i], isSelectorSpace) + " [" + FormatDuration(rangeMs) + "]))", true
			}
		}
		i++
	}
	return "", false
}

var aParser = regexp.MustCompile(`(?i)^\|\s*(?:json|logfmt|regexp|pattern|unpack)\b`)
