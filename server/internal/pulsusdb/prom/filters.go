package prom

import (
	"slices"
	"strings"

	"github.com/prometheus/prometheus/promql/parser"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

// filtersUnparsed is the refusal of label filters on a text the upstream parser cannot read
// (#193): the matchers cannot be placed, and the query is never sent without them.
func filtersUnparsed() *PlanError {
	return inputError("/filters", "query.invalid", "label filters need a query the planner can parse")
}

// filterError is row 5b: the filters' check as a planner refusal.
func filterError(p *labelfilter.Problem) *PlanError {
	return inputError(p.Pointer, p.Key, p.Message)
}

// matchersText is fs as PromQL matchers, comma-separated: each value a "…" string by the
// substitution table (encodeQuoted), a dotted name quoted the same way.
func matchersText(fs []labelfilter.Filter) string {
	var b strings.Builder
	for i, f := range fs {
		if i > 0 {
			b.WriteByte(',')
		}
		if labelfilter.Dotted(f.Name) {
			b.WriteByte('"')
			writeQuoted(&b, f.Name, '"')
			b.WriteByte('"')
		} else {
			b.WriteString(f.Name)
		}
		b.WriteString(`="`)
		writeQuoted(&b, f.Value, '"')
		b.WriteByte('"')
	}
	return b.String()
}

// insertion is one place the matchers go: before text[at], wrapped in braces or after a comma.
type insertion struct {
	at           int
	braces       bool // no braces yet: `{m}` after the metric name
	leadingComma bool
}

// selectorStarts is the start of every vector selector of text, or false when the upstream
// parser cannot read it (a panic included).
func selectorStarts(text string) (starts []int, ok bool) {
	defer func() {
		if recover() != nil {
			starts, ok = nil, false
		}
	}()
	expr, err := promParser.ParseExpr(text)
	if err != nil || expr == nil {
		return nil, false
	}
	parser.Inspect(expr, func(n parser.Node, _ []parser.Node) error {
		if vs, isVS := n.(*parser.VectorSelector); isVS {
			starts = append(starts, int(vs.PosRange.Start))
		}
		return nil
	})
	slices.Sort(starts)
	return slices.Compact(starts), true
}

func isMetricByte(b byte) bool { return isNameByte(b) || b == ':' }

// skipSpace skips whitespace and # comments from i.
func skipSpace(text string, i int) int {
	for i < len(text) {
		switch text[i] {
		case ' ', '\t', '\n', '\r':
			i++
		case '#':
			for i < len(text) && text[i] != '\n' {
				i++
			}
		default:
			return i
		}
	}
	return i
}

// skipString returns the end of the string opened at text[i] ('"', '\” or '`'); a backslash
// escapes the next byte outside backticks.
func skipString(text string, i int) int {
	q := text[i]
	for j := i + 1; j < len(text); j++ {
		switch {
		case text[j] == '\\' && q != '`':
			j++
		case text[j] == q:
			return j + 1
		}
	}
	return len(text)
}

// insertionAt is where the matchers go in the selector starting at text[i]: after its metric name
// in new braces, or before its closing brace. ok is false when the bytes are not as the parser read
// them (never for a parsed text).
func insertionAt(text string, i int) (insertion, bool) {
	j := i
	for j < len(text) && isMetricByte(text[j]) {
		j++
	}
	k := skipSpace(text, j)
	if k >= len(text) || text[k] != '{' {
		return insertion{at: j, braces: true}, j > i
	}
	last := byte('{')
	for m := k + 1; m < len(text); {
		switch c := text[m]; c {
		case '}':
			return insertion{at: m, leadingComma: last != '{' && last != ','}, true
		case '"', '\'', '`':
			m, last = skipString(text, m), c
		case ' ', '\t', '\n', '\r', '#':
			m = skipSpace(text, m)
		default:
			m, last = m+1, c
		}
	}
	return insertion{}, false
}

// applyFilters adds fs to every vector selector of text (#193): the filtered text and its segment
// map to text (an inserted byte maps to its insertion point). ok is false when the parser cannot
// read text; capped when the filtered text would pass MaxExpandedBytes.
func applyFilters(text string, fs []labelfilter.Filter) (out string, segs []segment, ok, capped bool) {
	starts, ok := selectorStarts(text)
	if !ok {
		return "", nil, false, false
	}
	m := matchersText(fs)
	ins := make([]insertion, 0, len(starts))
	size := len(text)
	for _, s := range starts {
		in, found := insertionAt(text, s)
		if !found {
			return "", nil, false, false
		}
		ins = append(ins, in)
		// `{m}` after a bare name, `,m` before a brace, `m` in empty braces: count the most.
		size += len(m)
		if in.braces {
			size += 2
		} else if in.leadingComma {
			size++
		}
	}
	if size > MaxExpandedBytes {
		return "", nil, true, true
	}
	var b strings.Builder
	b.Grow(size)
	from := 0
	for _, in := range ins {
		if in.at > from {
			segs = appendCopy(segs, b.Len(), from, in.at-from)
			b.WriteString(text[from:in.at])
		}
		start := b.Len()
		switch {
		case in.braces:
			b.WriteString("{" + m + "}")
		case in.leadingComma:
			b.WriteString("," + m)
		default:
			b.WriteString(m)
		}
		segs = append(segs, segment{sentFrom: start, sentLen: b.Len() - start, rawFrom: in.at, kind: segInsert})
		from = in.at
	}
	if from < len(text) {
		segs = appendCopy(segs, b.Len(), from, len(text)-from)
		b.WriteString(text[from:])
	}
	return b.String(), segs, true, false
}
