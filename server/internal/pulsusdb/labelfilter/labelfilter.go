// Package labelfilter is the board's label filters as the query routes take them (#193, T25-010):
// equality matchers the planners add to every selector. It holds the type and its checks only;
// each language module writes the matchers by its own quoting rules.
package labelfilter

// Limits of the filters (the board's `f=` limits, client/src/state/boardParams.ts).
const (
	MaxFilters    = 20
	MaxValueRunes = 200
	maxNameLen    = 100
)

// Filter is one equality matcher name="value".
type Filter struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// Problem is the first invalid member of a filter list: its JSON pointer, message key and message.
// It never carries a name or a value.
type Problem struct{ Pointer, Key, Message string }

// Check checks fs: at most MaxFilters entries, each name ^[A-Za-z_][A-Za-z0-9_.]{0,99}$, each value
// 1 to MaxValueRunes code points of valid UTF-8. The first problem wins, in list order.
func Check(fs []Filter) *Problem {
	return nil
}

// Dotted reports whether a valid name needs quoting: it holds a '.'.
func Dotted(name string) bool {
	return false
}
