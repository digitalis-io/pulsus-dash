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
// without the other, a string is in doubt, or an apostrophe or a comment stands in it.
func readSteps(text string, i int) (s steps, ok bool) {
	s.from = i
	depth := 0
	for j := i + 1; j < len(text); {
		if foreign(text, j) {
			return s, false
		}
		switch text[j] {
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

// foreign reports whether an apostrophe or the beginning of a comment stands at text[i]. TraceQL has neither, but a reader that
// had them would see other brackets.
func foreign(text string, i int) bool {
	return text[i] == '\'' || strings.HasPrefix(text[i:], "/*")
}

// place is what stands in an open bracket outside of `{ … }`.
type place int

const (
	inSteps  place = iota // `{ … }` and the operators between them
	inStages              // what follows a '|'
	inArgs                // the arguments of a function, or a sum
)

// bracket is an open bracket, or the whole text, while it is read. In inSteps it has parts, with operators between them, and each
// part needs a `{ … }` of its own before it ends or a '|' comes: without one it is about all steps, as `count() > 0` and `1 > 0` are.
type bracket struct {
	place place
	has   bool // the part has its `{ … }`
	want  bool // an operand must come next
}

// whole reports whether the part that was read last can end here.
func (b bracket) whole() bool { return b.has && !b.want }

// allSteps answers the `{ … }` of text. ok is false when a filter in each of them wouldn't hold for all that the query finds:
// brackets, braces or strings don't close as they open, or a part of the query has no `{ … }`.
func allSteps(text string) (found []steps, ok bool) {
	in := []bracket{{want: true}}
	for i := 0; i < len(text); {
		c := text[i]
		at := &in[len(in)-1]
		switch {
		case isSpace(c):
		case foreign(text, i), c == '}':
			return nil, false
		case c == '{':
			s, ok := readSteps(text, i)
			if !ok {
				return nil, false
			}
			found = append(found, s)
			if at.place == inSteps {
				at.has, at.want = true, false
			}
			i = s.to
		case c == ')':
			if len(in) == 1 || at.place == inSteps && !at.whole() {
				return nil, false
			}
			steps := at.place != inArgs
			in = in[:len(in)-1]
			if steps {
				in[len(in)-1].has, in[len(in)-1].want = true, false
			}
		case at.place != inSteps:
			switch {
			case c == '(':
				in = append(in, bracket{place: inArgs})
			case c == '"' || c == '`':
				end, ok := readString(text, i)
				if !ok {
					return nil, false
				}
				i = end - 1
			case at.place == inStages && besides(text, i):
				*at = bracket{want: true}
				i++
			case at.place == inStages && (c == '~' || strings.HasPrefix(text[i:], ">>") || strings.HasPrefix(text[i:], "<<")):
				return nil, false // no stage has an operator between steps, so what follows would be a part of its own
			}
		case c == '(':
			if !at.want {
				return nil, false
			}
			in = append(in, bracket{want: true})
		case besides(text, i):
			if !at.whole() {
				return nil, false
			}
			*at = bracket{want: true}
			i++
		case c == '|':
			if !at.whole() {
				return nil, false
			}
			at.place = inStages
		case strings.IndexByte(betweenSteps, c) >= 0:
			if !at.whole() {
				return nil, false
			}
			*at = bracket{want: true}
			for i+1 < len(text) && strings.IndexByte(betweenSteps, text[i+1]) >= 0 {
				i++
			}
		case strings.IndexByte("+-*/%^", c) >= 0:
			if at.want {
				return nil, false
			}
			at.want = true
		case c >= '0' && c <= '9': // a number may stand beside steps in a sum, never for them
			if !at.want {
				return nil, false
			}
			at.want = false
			for i+1 < len(text) && (text[i+1] == '.' || text[i+1] >= '0' && text[i+1] <= '9') {
				i++
			}
		case at.whole() && call(text, i) == "with":
			i += strings.IndexByte(text[i:], '(')
			in = append(in, bracket{place: inArgs})
		default:
			return nil, false
		}
		i++
	}
	last := in[len(in)-1]
	return found, len(in) == 1 && (last.place == inStages || last.whole())
}

// betweenSteps are the bytes of the operators between two steps, such as `>>` and `!~`.
const betweenSteps = "&<>!~="

// besides reports whether `||` or `&&` stands at text[i].
func besides(text string, i int) bool {
	return strings.HasPrefix(text[i:], "||") || strings.HasPrefix(text[i:], "&&")
}

// filtersOpen is the refusal of a query that the filters wouldn't hold for.
func filtersOpen() *PlanError {
	return inputError("/query", "traces.filters_open", "the filters can't be added to this query: a bracket, brace or quote in it isn't closed or closes nothing, a part of it has no { … }, or it has an apostrophe or a comment outside its strings")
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
