package traces

import (
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

// conditions is fs as TraceQL: `.name = "value"`, each about the attribute of just this name, on the step or its
// resource, and its value as text.
func conditions(fs []labelfilter.Filter) string {
	var b strings.Builder
	for i, f := range fs {
		if i > 0 {
			b.WriteString(" && ")
		}
		b.WriteString("." + f.Name + ` = "`)
		writeDQ(&b, f.Value)
		b.WriteByte('"')
	}
	return b.String()
}

// closing is where the `{ … }` that opens at text[i] closes, and whether anything stands in it; ok false when it is
// not closed.
func closing(text string, i int) (at int, any, ok bool) {
	for j := i + 1; j < len(text); {
		switch c := text[j]; {
		case c == '}':
			return j, any, true
		case c == '"' || c == '`':
			any, j = true, skipString(text, j)
		default:
			any = any || !isSpace(c)
			j++
		}
	}
	return 0, false, false
}

// applyFilters adds fs to every closed `{ … }` of text, outside strings: `{ a || b }` becomes
// `{ (a || b) && .name = "value" }`, so that a filter holds whatever the conditions are. It answers the filtered text and its map to
// text (nil: nothing was put in). A `{` that isn't closed is left as it is: the source refuses it. capped: the text
// would pass MaxExpandedBytes.
func applyFilters(text string, fs []labelfilter.Filter) (out string, segs []segment, capped bool) {
	if len(fs) == 0 {
		return text, nil, false
	}
	type insert struct {
		at   int
		text string
	}
	alone := conditions(fs)
	after := ") && " + alone + " "
	alone += " "
	var ins []insert
	size := len(text)
	for i := 0; i < len(text); {
		switch text[i] {
		case '"', '`':
			i = skipString(text, i)
		case '{':
			end, any, ok := closing(text, i)
			if !ok {
				i = len(text)
				continue
			}
			if any {
				ins = append(ins, insert{i + 1, "("}, insert{end, after})
				size += 1 + len(after)
			} else {
				ins = append(ins, insert{end, alone})
				size += len(alone)
			}
			if size > MaxExpandedBytes {
				return "", nil, true
			}
			i = end + 1
		default:
			i++
		}
	}
	if len(ins) == 0 {
		return text, nil, false
	}
	var b strings.Builder
	b.Grow(size)
	from := 0
	copyTo := func(to int) {
		if to > from {
			segs = appendCopy(segs, b.Len(), from, to-from)
			b.WriteString(text[from:to])
			from = to
		}
	}
	for _, p := range ins {
		copyTo(p.at)
		segs = append(segs, segment{sentFrom: b.Len(), sentLen: len(p.text), rawFrom: p.at, kind: segInsert})
		b.WriteString(p.text)
	}
	copyTo(len(text))
	return b.String(), segs, false
}
