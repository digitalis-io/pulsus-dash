package prom

import "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"

// Matcher is one matcher of a selector.
type Matcher struct {
	Label string `json:"label"`
	Op    string `json:"op"`
	Value string `json:"value"`
}

// CheckMatchers checks ms.
func CheckMatchers([]Matcher) *PlanError { return nil }

// Selector writes a selector.
func Selector([]Matcher, []labelfilter.Filter, string) string { return "" }

// ContainsPattern is the pattern of a part.
func ContainsPattern(string) string { return "" }
