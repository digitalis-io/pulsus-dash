package listgen

import (
	"regexp"
	"strconv"
	"strings"
)

// A reader of the selectors and the two queries that our server sends, and no more: the parser of the language is another package's.

const metricName = "__name__"

// matcher is one matcher of a selector; matches is of a label's value, "" without the label.
type matcher struct {
	name, op, value string
	matches         func(string) bool
}

var (
	bareName = regexp.MustCompile(`^[a-zA-Z_:][a-zA-Z0-9_:]*`)
	oneMatch = regexp.MustCompile(`^\s*(?:([a-zA-Z_][a-zA-Z0-9_]*)|("(?:[^"\\]|\\.)*"))\s*(=~|!~|!=|=)\s*("(?:[^"\\]|\\.)*")\s*(,|$)`)
	highest  = regexp.MustCompile(`^topk\((\d{1,4}), (?:last_over_time\((.+)\[5m\]\)|count by \((?:([a-zA-Z_][a-zA-Z0-9_]*)|("(?:[^"\\]|\\.)*"))\) \(last_over_time\((.+)\[5m\]\)\))\)$`)
)

// matchersOf reads `name{…}`, where either part may be missing. As in the language, it refuses what nothing narrows.
func matchersOf(text string) ([]matcher, bool) {
	var out []matcher
	text = strings.TrimSpace(text)
	if name := bareName.FindString(text); name != "" {
		out = append(out, newMatcher(metricName, "=", name, nil))
		text = text[len(name):]
	}
	if text != "" {
		if len(text) < 2 || text[0] != '{' || text[len(text)-1] != '}' {
			return nil, false
		}
		for text = text[1 : len(text)-1]; strings.TrimSpace(text) != ""; {
			m := oneMatch.FindStringSubmatch(text)
			if m == nil {
				return nil, false
			}
			text = text[len(m[0]):]
			name, value := m[1], ""
			var err error
			if m[2] != "" {
				if name, err = strconv.Unquote(m[2]); err != nil {
					return nil, false
				}
			}
			if value, err = strconv.Unquote(m[4]); err != nil {
				return nil, false
			}
			var re *regexp.Regexp
			if strings.HasSuffix(m[3], "~") {
				if re, err = regexp.Compile("^(?s:" + value + ")$"); err != nil {
					return nil, false
				}
			}
			out = append(out, newMatcher(name, m[3], value, re))
		}
	}
	for _, m := range out {
		if !m.matches("") {
			return out, true
		}
	}
	return nil, false
}

func newMatcher(name, op, value string, re *regexp.Regexp) matcher {
	return matcher{name, op, value, func(v string) bool {
		yes := v == value
		if re != nil {
			yes = re.MatchString(v)
		}
		return yes != (op[0] == '!')
	}}
}

// topQuery is topk(k, last_over_time(m{…}[5m])), or with by topk(k, count by (by) (last_over_time(m{…}[5m]))).
type topQuery struct {
	k        int
	by       string
	matchers []matcher
}

func topOf(text string) (topQuery, bool) {
	m := highest.FindStringSubmatch(text)
	if m == nil {
		return topQuery{}, false
	}
	k, _ := strconv.Atoi(m[1])
	t := topQuery{k: k, by: m[3]}
	if m[4] != "" {
		t.by, _ = strconv.Unquote(m[4])
	}
	var ok bool
	t.matchers, ok = matchersOf(m[2] + m[5])
	return t, ok
}
