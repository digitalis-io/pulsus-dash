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

// steps is a `{ … }` of a text: where its braces stand, and whether anything stands between them.
type steps struct {
	from, to int
	any      bool
}

// beforeQuote are the bytes that end a name, so that a quote behind them begins a string, as it does behind a space. Behind any
// other (names have '-' and '/', too) it may belong to a name, and then what follows isn't text.
const beforeQuote = "(=~,<>{!&|"

// readString is the end of the string that opens at text[i], behind its closing quote; ok false when it isn't certain that every
// reader ends it there: it isn't closed, a "…" has a line feed, or it may be a part of a name. A name in quotes begins behind a dot.
func readString(text string, i int) (end int, ok bool) {
	q := text[i]
	if i > 0 && !isSpace(text[i-1]) && strings.IndexByte(beforeQuote, text[i-1]) < 0 && (q != '"' || text[i-1] != '.') {
		return 0, false
	}
	for j := i + 1; j < len(text); j++ {
		switch c := text[j]; {
		case c == q:
			return j + 1, true
		case q == '"' && c == '\n':
			return 0, false
		case q == '"' && c == '\\':
			if j++; j < len(text) && text[j] == '\n' {
				return 0, false
			}
		}
	}
	return 0, false
}

// readSteps reads the `{ … }` that opens at text[i]; ok false when it isn't closed, a bracket in it closes or opens
// without the other, or a string is in doubt.
func readSteps(text string, i int) (s steps, ok bool) {
	s.from = i
	depth := 0
	for j := i + 1; j < len(text); {
		switch c := text[j]; c {
		case '}':
			s.to = j
			return s, depth == 0
		case '{':
			return s, false
		case '"', '`':
			if j, ok = readString(text, j); !ok {
				return s, false
			}
			s.any = true
			continue
		case '(':
			depth++
		case ')':
			if depth--; depth < 0 {
				return s, false
			}
		}
		s.any = s.any || !isSpace(text[j])
		j++
	}
	return s, false
}

// place is what stands in an open bracket outside of `{ … }`.
type place int

const (
	inSteps  place = iota // `{ … }` and the operators between them
	inStages              // what follows a '|'
	inArgs                // the arguments of a function, or a sum
)

// allSteps answers the `{ … }` of text. ok is false when a filter in each of them wouldn't hold for all that the query finds:
// brackets, braces or strings don't close as they open, or a part of the query, such as `count() > 0`, is about
// steps of no `{ … }`, which is about all of them.
func allSteps(text string) (found []steps, ok bool) {
	in := []place{inSteps}
	want := true // in inSteps: a `{ … }` must come next
	for i := 0; i < len(text); {
		c := text[i]
		at := &in[len(in)-1]
		switch {
		case isSpace(c):
		case c == '{':
			s, ok := readSteps(text, i)
			if !ok {
				return nil, false
			}
			found = append(found, s)
			want = want && *at != inSteps
			i = s.to
		case c == '}':
			return nil, false
		case c == '(':
			if *at == inSteps && want {
				in = append(in, inSteps)
			} else {
				in = append(in, inArgs)
			}
		case c == ')':
			if len(in) == 1 || *at == inSteps && want {
				return nil, false
			}
			in = in[:len(in)-1]
		case *at == inArgs, c == '"', c == '`':
			if c == '"' || c == '`' {
				end, ok := readString(text, i)
				if !ok || *at == inSteps {
					return nil, false
				}
				i = end - 1
			}
		case (c == '|' || c == '&') && i+1 < len(text) && text[i+1] == c:
			*at, want = inSteps, true
			i++
		case *at == inStages:
		case c == '|':
			if want {
				return nil, false
			}
			*at = inStages
		case strings.IndexByte("&<>!~=+-*/%^", c) >= 0:
			want = true
		case c >= '0' && c <= '9':
			for i+1 < len(text) && (text[i+1] == '.' || text[i+1] >= '0' && text[i+1] <= '9') {
				i++
			}
			want = false
		case want || !isNameByte(c):
			return nil, false
		}
		i++
	}
	return found, len(found) > 0 && len(in) == 1 && (in[0] != inSteps || !want)
}

// filtersOpen is the refusal of a query that the filters wouldn't hold for.
func filtersOpen() *PlanError {
	return inputError("/query", "traces.filters_open", "the filters can't be added to this query: a bracket, brace or quote in it isn't closed or closes nothing, or a part of it doesn't begin with { … }")
}

// applyFilters adds fs to every `{ … }` of text: `{ a || b }` becomes `{ (a || b) && .name = "value" }`, so that a filter holds
// whatever the conditions are. It answers the filtered text and its map to text (nil: nothing was put in). It refuses a text
// that the filters wouldn't hold for (allSteps), and one that would pass MaxExpandedBytes.
func applyFilters(text string, fs []labelfilter.Filter) (out string, segs []segment, refused *PlanError) {
	if len(fs) == 0 {
		return text, nil, nil
	}
	found, ok := allSteps(text)
	if !ok {
		return "", nil, filtersOpen()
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
	for _, f := range found {
		if f.any {
			ins = append(ins, insert{f.from + 1, "("}, insert{f.to, after})
			size += 1 + len(after)
		} else {
			ins = append(ins, insert{f.to, alone})
			size += len(alone)
		}
		if size > MaxExpandedBytes {
			return "", nil, processingCap()
		}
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
	return b.String(), segs, nil
}
