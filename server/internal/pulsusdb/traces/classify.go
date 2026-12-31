package traces

import "slices"

// Kind is what a TraceQL query asks for.
type Kind int

// The kinds: a search for traces, or numbers over time.
const (
	KindSearch Kind = iota + 1
	KindMetrics
)

// metricFuncs are the functions that make numbers of steps: one after a top-level '|' makes the query KindMetrics.
var metricFuncs = []string{"rate", "count_over_time", "sum_over_time", "min_over_time",
	"max_over_time", "avg_over_time", "quantile_over_time", "histogram_over_time", "compare"}

// Class is what the shape of a query says. Nothing in strings counts.
type Class struct {
	Kind Kind
	Func string // KindMetrics: the function
	Sets int    // how many `{ … }` stand before the first '|'
	// ByHand: an operator between steps (`>>`, `>`, `~` and their like) stands there, too.
	ByHand bool
	// Time: the function measures a duration.
	Time bool
	// Ranked: topk or bottomk after a function with by.
	Ranked bool
	// Hints: a top-level with(…), after which no stage can stand.
	Hints bool
}

// OfSteps reports whether the function measures the steps of a slice of time, so that a slice without steps has no
// number; counts and sums are 0 there.
func (c Class) OfSteps() bool {
	switch c.Func {
	case "min_over_time", "max_over_time", "avg_over_time", "quantile_over_time":
		return true
	}
	return false
}

// countable is the refusal of numbers about more than one `{ … }`.
func (c Class) countable() *PlanError {
	switch {
	case c.Kind != KindMetrics:
		return nil
	case c.ByHand:
		return inputError("/query", "traces.by_hand", "a query with an operator between steps can be searched, not counted")
	case c.Sets > 1:
		return inputError("/query", "traces.two_steps", "a query about two steps of one request can be searched, not counted")
	}
	return nil
}

func isSpace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v'
}

// skipString is the end of the string that opens at text[i] (a '"' or a '`'), behind its closing quote. A "…" string
// also ends before a line feed, as the substitution reads it.
func skipString(text string, i int) int {
	q := text[i]
	for i++; i < len(text); i++ {
		switch c := text[i]; {
		case c == q:
			return i + 1
		case q == '"' && c == '\\':
			i++
		case q == '"' && c == '\n':
			return i
		}
	}
	return len(text)
}

// call reads spaces, a name, spaces and '(' at text[i:]; "" when they don't stand there.
func call(text string, i int) string {
	for i < len(text) && isSpace(text[i]) {
		i++
	}
	j := i
	for j < len(text) && isNameByte(text[j]) {
		j++
	}
	name := text[i:j]
	for j < len(text) && isSpace(text[j]) {
		j++
	}
	if j < len(text) && text[j] == '(' {
		return name
	}
	return ""
}

// Classify reads the shape of a query, outside its strings.
func Classify(text string) Class {
	c := Class{Kind: KindSearch}
	depth, piped, by, top := 0, false, false, false
	for i := 0; i < len(text); {
		b := text[i]
		switch {
		case b == '"' || b == '`':
			i = skipString(text, i)
			continue
		case b == '{':
			if depth == 0 && !piped {
				c.Sets++
			}
			depth++
		case b == '}':
			depth = max(0, depth-1)
		case depth > 0:
		case b == '|' && i+1 < len(text) && text[i+1] == '|':
			i += 2
			continue
		case b == '|':
			piped = true
			name := call(text, i+1)
			switch {
			case c.Kind == KindSearch && slices.Contains(metricFuncs, name):
				c.Kind, c.Func = KindMetrics, name
			case name == "topk" || name == "bottomk":
				top = true
			}
		case !piped && (b == '>' || b == '<' || b == '~'):
			c.ByHand = true
		case isNameStart(b):
			switch call(text, i) {
			case "by":
				by = true
			case "with":
				c.Hints = true
			}
			for i < len(text) && isNameByte(text[i]) {
				i++
			}
			continue
		}
		i++
	}
	c.Ranked = c.Kind == KindMetrics && by && top
	return c
}
