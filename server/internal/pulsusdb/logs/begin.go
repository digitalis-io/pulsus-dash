package logs

import (
	"regexp"
	"slices"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

// The queries behind a query of everything (T07-042). A "$" in a value is written \x24, so that none is taken for a variable.

// Where says which streams: those that have a label, or that one of its values, or none of them; or all, naming the label.
type Where struct {
	label, op string
	values    []string
}

// Has is the streams with the label.
func Has(label string) Where { return Where{label, "=~", nil} }

// Named is all streams; the sizes that are asked for are then also those of the label.
func Named(label string) Where { return Where{label, "*", nil} }

// In is the streams with one of the values of the label; "" is that of those without it.
func In(label string, values ...string) Where { return Where{label, "=", values} }

// NotIn is the streams with none of the values, if there is one.
func NotIn(label string, values ...string) Where { return Where{label, "!=", values} }

// Streams is a selector. One of its parts has to ask for a label with a value.
func Streams(fs []labelfilter.Filter, ws ...Where) string {
	var out []string
	for _, w := range ws {
		switch {
		case w.op == "=~":
			out = append(out, w.label+`=~".+"`)
		case w.op == "*":
			out = append(out, w.label+`=~".*"`)
		case len(w.values) == 1:
			out = append(out, w.label+w.op+plainText(w.values[0]))
		case len(w.values) > 1:
			parts := make([]string, len(w.values))
			for i, v := range w.values {
				parts[i] = regexp.QuoteMeta(v)
			}
			out = append(out, w.label+map[string]string{"=": "=~", "!=": "!~"}[w.op]+plainText(strings.Join(parts, "|")))
		}
	}
	if len(fs) > 0 {
		out = append(out, matchersText(fs))
	}
	return "{" + strings.Join(out, ", ") + "}"
}

func plainText(v string) string { return `"` + strings.ReplaceAll(encodeDQ(v), "$", `\x24`) + `"` }

// LabelsUsed are the labels that the selectors of a query name, each once.
func LabelsUsed(text string) []string {
	var out []string
	for _, s := range Classify(text).Selectors {
		readSelector(text, s.From, func(name string) {
			if validName(name) && !slices.Contains(out, name) {
				out = append(out, name)
			}
		})
	}
	return out
}
