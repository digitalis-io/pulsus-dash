// Package labelfilter is the board's label filters as the query routes take them (#193, T25-010):
// equality matchers the planners add to every selector. It holds the type and its checks only;
// each language module writes the matchers by its own quoting rules.
package labelfilter

import (
	"strconv"
	"strings"
	"unicode/utf8"
)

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
	if len(fs) > MaxFilters {
		return &Problem{"/filters", "field.range", "filters must have at most 20 entries"}
	}
	for i, f := range fs {
		at := "/filters/" + strconv.Itoa(i)
		if !validName(f.Name) {
			return &Problem{at + "/name", "field.pattern", "a filter name must match ^[A-Za-z_][A-Za-z0-9_.]{0,99}$"}
		}
		if !utf8.ValidString(f.Value) {
			return &Problem{at + "/value", "field.range", "a filter value must be UTF-8"}
		}
		if n := utf8.RuneCountInString(f.Value); n < 1 || n > MaxValueRunes {
			return &Problem{at + "/value", "field.range", "a filter value must be 1 to 200 characters"}
		}
	}
	return nil
}

func validName(n string) bool {
	if n == "" || len(n) > maxNameLen || !nameStart(n[0]) {
		return false
	}
	for i := 1; i < len(n); i++ {
		if !nameStart(n[i]) && (n[i] < '0' || n[i] > '9') && n[i] != '.' {
			return false
		}
	}
	return true
}

func nameStart(b byte) bool { return b == '_' || (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') }

// Dotted reports whether a valid name needs quoting: it holds a '.'.
func Dotted(name string) bool {
	return strings.IndexByte(name, '.') >= 0
}
