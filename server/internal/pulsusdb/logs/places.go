package logs

import (
	"regexp"
	"slices"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

// The query of the places route (T07-035): how many lines each value of a label has, by level.

// maxPlacesBytes is the room for names in one such query. The filters take at most half of MaxSentBytes.
const maxPlacesBytes = MaxSentBytes / 2

// placeLevels are the labels of the volume template, so that both count levels alike.
var placeLevels = []string{"level", "detected_level"}

// ValidLabel reports whether a query can group by a label of this name.
func ValidLabel(name string) bool { return validName(name) }

// CheckFilters is the check of the label filters alone, for a request without a query.
func CheckFilters(fs []labelfilter.Filter) *PlanError {
	if p := labelfilter.Check(fs); p != nil {
		return filterError(p)
	}
	return nil
}

// CountPlaces counts the lines of names, which are values of label, by name and level. Without names it would
// count every stream: the caller has at least one, and none that is empty, which would match streams without the label.
func CountPlaces(label string, names []string, fs []labelfilter.Filter, rangeMs int64) string {
	var b strings.Builder
	for i, n := range names {
		if i > 0 {
			b.WriteByte('|')
		}
		b.WriteString(placeText(n))
	}
	filters := ""
	if len(fs) > 0 {
		filters = "," + matchersText(fs)
	}
	by := []string{label}
	for _, l := range placeLevels {
		if !slices.Contains(by, l) {
			by = append(by, l)
		}
	}
	return "sum by (" + strings.Join(by, ", ") + ") (count_over_time({" + label + `=~"` + b.String() + `"` + filters +
		"} [" + FormatDuration(rangeMs) + "]))"
}

func placeText(name string) string { return encodeDQ(regexp.QuoteMeta(name)) }

// FitPlaces is how many of names, from the first, one query has room for: at least one.
func FitPlaces(names []string) int {
	size := 0
	for i, n := range names {
		if size += len(placeText(n)) + 1; size > maxPlacesBytes && i > 0 {
			return i
		}
	}
	return len(names)
}
