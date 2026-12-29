package logs

import (
	"strconv"
	"strings"
)

// The queries the field routes make around a line query (T07-033). Each keeps one label of the
// extracted ones: without it every line is a group of its own, which the database refuses at some size.

// fieldAlias is the name of the counted field in those queries, so that no label can have it already.
const fieldAlias = "pulsus_dash_field"

// LineQuery reports whether a plan is a query for lines: one stream selector, at the start and closed,
// and no range after it. Only such a text may be put into one of the queries here.
func LineQuery(p Planned) bool {
	if len(p.Class.Selectors) != 1 || !closed(p.Query, p.Class.Selectors[0]) ||
		strings.TrimFunc(p.Query[:p.Class.Selectors[0].From], isSelectorSpace) != "" {
		return false
	}
	for i := p.Class.Selectors[0].To; i < len(p.Query); {
		switch p.Query[i] {
		case '"', '`':
			_, _, i = readString(p.Query, i)
		case '[', ']', '(', ')':
			if !inFilter(p.Query, p.Class.Selectors[0].To, i) {
				return false
			}
			i++
		default:
			i++
		}
	}
	return true
}

// inFilter reports whether the bracket at i can be in a line query: only round ones can, as in
// `| (a="1" or b="2")` and `ip("…")`, and only while they are balanced from the start.
func inFilter(text string, from, i int) bool {
	if text[i] == '[' || text[i] == ']' {
		return false
	}
	depth := 0
	for j := from; j <= i; {
		switch text[j] {
		case '"', '`':
			_, _, j = readString(text, j)
			continue
		case '(':
			depth++
		case ')':
			depth--
		}
		if depth < 0 {
			return false
		}
		j++
	}
	return true
}

// CountLines counts the lines of a line query: sum(count_over_time(… [range])). Lines a parser
// failed on count too, as they show in the list.
func CountLines(p Planned, rangeMs int64) string {
	text := p.Query
	if !SelectorOnly(p.Query, p.Class) {
		text += " | drop __error__, __error_details__ | keep " + fieldAlias
	}
	return "sum(count_over_time(" + text + " [" + FormatDuration(rangeMs) + "]))"
}

// FieldRef names a field: by its label, or by the parser and where that finds it in the line.
type FieldRef struct {
	Name   string
	Parser string // "json", "logfmt" or "" for a label of the query's result
	Path   []string
}

// CountValues is the query for the top most frequent values of a field and the lines of each; ok is
// false for a field no query can name.
func CountValues(p Planned, f FieldRef, top int, rangeMs int64) (query string, ok bool) {
	name, stage := f.Name, ""
	switch {
	case f.Parser == "json" && len(f.Path) > 0:
		var at strings.Builder
		for _, key := range f.Path {
			at.WriteString(`["` + encodeDQ(key) + `"]`)
		}
		name, stage = fieldAlias, ` | json `+fieldAlias+`="`+encodeDQ(at.String())+`"`
	case f.Parser == "logfmt" && len(f.Path) == 1 && validName(f.Path[0]):
		name, stage = fieldAlias, ` | logfmt `+fieldAlias+`="`+f.Path[0]+`"`
	case f.Parser != "" || !validName(f.Name):
		return "", false
	}
	if stage != "" {
		stage += ` | __error__=""`
	} else if !SelectorOnly(p.Query, p.Class) {
		stage = ` | drop __error__, __error_details__`
	}
	q := "topk(" + strconv.Itoa(top) + ", sum by (" + name + ") (count_over_time(" + p.Query + stage + " | " + name + `!="" | keep ` + name +
		" [" + FormatDuration(rangeMs) + "])))"
	return q, len(q) <= MaxSentBytes
}

// FieldOf is the name CountValues' answer has the field under.
func FieldOf(f FieldRef) string {
	if f.Parser != "" {
		return fieldAlias
	}
	return f.Name
}
