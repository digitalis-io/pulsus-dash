package logs

// The queries behind the lists of labels, fields and values of log lines (T07-041).

// Matcher is a matcher of a selector, unquoted.
type Matcher struct{ Label, Op, Value string }

// Matchers are those of the first selector of text; false: one of them can't be read.
func Matchers(text string) ([]Matcher, bool) { return nil, false }

// StagesWithout is what follows the selector of a line query, without the filters that are about name alone.
func StagesWithout(p Planned, name string) string { return "" }

// CountLabel counts the lines of a selector and its stages by a label.
func CountLabel(selector, stages, label string, rangeMs int64) (query string, ok bool) {
	return "", false
}

// Used are the labels that the selectors of a query name, and the values that they ask for by name, each once.
func Used(text string) (labels []string, values [][2]string) { return nil, nil }
