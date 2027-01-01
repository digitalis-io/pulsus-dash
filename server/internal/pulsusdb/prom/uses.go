package prom

import (
	"maps"
	"slices"
	"strings"

	"github.com/prometheus/prometheus/model/labels"
	"github.com/prometheus/prometheus/promql/parser"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
	"github.com/digitalis-io/pulsus-dash/server/internal/varquery"
)

// What a variable of a board is taken for when only the shape of the query matters: a name, a duration or a number. A
// name with anyName in it isn't one of the query's.
const (
	anyName    = "pulsus_any"
	maxGuessed = 3 // variables that are tried apart from each other
	metricName = "__name__"
)

var guesses = []string{anyName, "1m", "1"}

// LabelValue is a value of a label.
type LabelValue struct{ Label, Value string }

// Uses are the metrics, the labels and the values that the query of a board names, each once: a label in a matcher, by or on; a value
// that a matcher asks for as it is, or as one of several (a|b). The query may be a variable's, label_values(…). Of a text that can't be read there are none.
func Uses(text string) (metrics, names []string, values []LabelValue) {
	m, l, v := map[string]bool{}, map[string]bool{}, map[LabelValue]bool{}
	if q, err := varquery.Parse("promql", text); err == nil {
		l[q.Label] = true
		text = q.Selector
	}
	if expr := parseWithAny(text); expr != nil {
		collect(expr, m, l, v)
	}
	for _, x := range []map[string]bool{m, l} {
		maps.DeleteFunc(x, func(n string, _ bool) bool { return n == "" || strings.Contains(n, anyName) })
	}
	delete(l, metricName)
	maps.DeleteFunc(v, func(x LabelValue, _ bool) bool {
		return x.Value == "" || x.Label == metricName || strings.Contains(x.Value, anyName) || strings.Contains(x.Label, anyName)
	})
	return slices.Collect(maps.Keys(m)), slices.Collect(maps.Keys(l)), slices.Collect(maps.Keys(v))
}

// literals are the values that a pattern names one by one, as a|b or (a|b); none if there is anything else in it. What it stands for
// beside that, as web-[0-9] does for ten values, nobody wrote.
func literals(pattern string) (out []string) {
	for _, open := range []string{"(?:", "("} {
		if in, ok := strings.CutPrefix(pattern, open); ok && strings.HasSuffix(in, ")") {
			pattern = in[:len(in)-1]
			break
		}
	}
	var b strings.Builder
	for i := 0; i < len(pattern); i++ {
		switch c := pattern[i]; {
		case c == '|':
			out = append(out, b.String())
			b.Reset()
		case c == '\\' && i+1 < len(pattern) && strings.IndexByte(signs+"-", pattern[i+1]) >= 0:
			i++
			b.WriteByte(pattern[i])
		case strings.IndexByte(signs, c) >= 0:
			return nil
		default:
			b.WriteByte(c)
		}
	}
	return append(out, b.String())
}

const signs = `\.+*?()|[]{}^$` // that mean something in a pattern

func collect(expr parser.Expr, metrics, names map[string]bool, values map[LabelValue]bool) {
	add := func(ls []string) {
		for _, n := range ls {
			names[n] = true
		}
	}
	parser.Inspect(expr, func(n parser.Node, _ []parser.Node) error {
		switch v := n.(type) {
		case *parser.VectorSelector:
			for _, m := range v.LabelMatchers {
				if m.Name == metricName && m.Type == labels.MatchEqual {
					metrics[m.Value] = true
				}
				names[m.Name] = true
				switch m.Type {
				case labels.MatchEqual:
					values[LabelValue{m.Name, m.Value}] = true
				case labels.MatchRegexp:
					for _, x := range literals(m.Value) {
						values[LabelValue{m.Name, x}] = true
					}
				}
			}
		case *parser.AggregateExpr:
			if !v.Without {
				add(v.Grouping)
			}
		case *parser.BinaryExpr:
			if v.VectorMatching != nil && v.VectorMatching.On {
				add(v.VectorMatching.MatchingLabels)
			}
		}
		return nil
	})
}

// parseWithAny parses text with something in place of its variables; nil when nothing fits.
func parseWithAny(text string) (expr parser.Expr) {
	defer func() {
		if recover() != nil {
			expr = nil
		}
	}()
	if text == "" {
		return nil
	}
	missing := substitute(text, nil, placeholders(), false, scanOptions{}).missing
	// What stands in a string can be anything: only the others are tried.
	outside := substitute(withoutStrings(text), nil, placeholders(), false, scanOptions{}).missing
	tries := 1
	for range min(len(outside), maxGuessed) {
		tries *= len(guesses)
	}
	for try := range tries {
		vs := map[string]vars.Value{}
		for _, n := range missing {
			vs[n] = vars.Literal(anyName)
		}
		for _, n := range outside[:min(len(outside), maxGuessed)] {
			vs[n] = vars.Literal(guesses[try%len(guesses)])
			try /= len(guesses)
		}
		if s := substitute(text, vs, placeholders(), true, scanOptions{}); s.size <= MaxExpandedBytes {
			if e, err := promParser.ParseExpr(s.text); err == nil {
				return e
			}
		}
	}
	return nil
}

// withoutStrings is text with every string empty and without comments.
func withoutStrings(text string) string {
	var b strings.Builder
	for i := 0; i < len(text); {
		switch c := text[i]; c {
		case '"', '\'', '`':
			b.WriteString(`""`)
			i = skipString(text, i)
		case '#':
			b.WriteByte(' ')
			i = skipSpace(text, i)
		default:
			b.WriteByte(c)
			i++
		}
	}
	return b.String()
}
