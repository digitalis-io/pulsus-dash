package logs

import (
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

// filterError is row 5b: the filters' check as a planner refusal.
func filterError(p *labelfilter.Problem) *PlanError {
	return inputError(p.Pointer, p.Key, p.Message)
}

// matchersText is fs as LogQL matchers, comma-separated: each value a "…" string (encodeDQ), a
// dotted name quoted the same way (the selector reader takes a quoted label name).
func matchersText(fs []labelfilter.Filter) string {
	var b strings.Builder
	for i, f := range fs {
		if i > 0 {
			b.WriteByte(',')
		}
		if labelfilter.Dotted(f.Name) {
			b.WriteString(`"` + encodeDQ(f.Name) + `"`)
		} else {
			b.WriteString(f.Name)
		}
		b.WriteString(`="` + encodeDQ(f.Value) + `"`)
	}
	return b.String()
}

// closingBrace reads the selector whose '{' is at text[i] (strings skipped, as readSelector): the
// offset of its '}', whether a matcher must be preceded by a comma there, and false when it is
// not closed.
func closingBrace(text string, i int) (at int, comma, ok bool) {
	last := byte('{')
	for j := i + 1; j < len(text); {
		switch c := text[j]; {
		case c == '}':
			return j, last != '{' && last != ',', true
		case c == '"' || c == '`':
			_, _, j = readString(text, j)
			last = c
		case c == ' ' || c == '\t' || c == '\r' || c == '\n':
			j++
		default:
			last = c
			j++
		}
	}
	return 0, false, false
}

// applyFilters adds fs to every closed stream selector of text (#193), outside strings as Classify
// reads them: the filtered text and its segment map to text (an inserted byte maps to its
// insertion point). An unclosed selector is left as written: PulsusDB refuses it. capped is true
// when the filtered text would pass MaxExpandedBytes.
func applyFilters(text string, fs []labelfilter.Filter) (out string, segs []segment, capped bool) {
	m := matchersText(fs)
	type ins struct {
		at    int
		comma bool
	}
	var at []ins
	size := len(text)
	for i := 0; i < len(text); {
		switch text[i] {
		case '"', '`':
			_, _, i = readString(text, i)
		case '{':
			j, comma, ok := closingBrace(text, i)
			if !ok {
				i = len(text)
				continue
			}
			at = append(at, ins{at: j, comma: comma})
			size += len(m) + 1
			i = j + 1
		default:
			i++
		}
	}
	if size > MaxExpandedBytes {
		return "", nil, true
	}
	var b strings.Builder
	b.Grow(size)
	from := 0
	for _, p := range at {
		if p.at > from {
			segs = appendCopy(segs, b.Len(), from, p.at-from)
			b.WriteString(text[from:p.at])
		}
		start := b.Len()
		if p.comma {
			b.WriteByte(',')
		}
		b.WriteString(m)
		segs = append(segs, segment{sentFrom: start, sentLen: b.Len() - start, rawFrom: p.at, kind: segInsert})
		from = p.at
	}
	if from < len(text) {
		segs = appendCopy(segs, b.Len(), from, len(text)-from)
		b.WriteString(text[from:])
	}
	return b.String(), segs, false
}
