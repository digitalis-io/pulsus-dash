package pdbsource

import (
	"cmp"
	"errors"
	"io"
	"slices"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// mapResult is §4.3 (T16-003): an instant vector gives one series per element, its labels sorted
// (__name__ kept) and its value as given (NaN and ±Inf kept); a scalar one series without labels;
// an empty vector no series. Any other result type, a cut answer, skipped native-histogram samples
// or two elements with one label set fail the tick: never an empty or a partial answer. The series
// are sorted by labels.
func mapResult(rs *pulsusdb.ResultStream) ([]eval.Series, error) {
	var out []eval.Series
	switch rs.Type() {
	case pulsusdb.ResultScalar:
		_, v, _ := rs.Scalar()
		out = []eval.Series{{Value: v}}
	case pulsusdb.ResultVector:
		for {
			s, err := rs.Next()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return nil, err
			}
			if len(s.Values) == 0 {
				continue
			}
			out = append(out, eval.Series{Labels: s.Labels, Value: s.Values[0]})
		}
	default:
		return nil, ErrResultType
	}
	comp := rs.Completeness()
	switch {
	case comp.Truncated:
		return nil, ErrTruncated
	case comp.SkippedHistograms > 0:
		return nil, ErrHistogramUnsupported
	}
	slices.SortFunc(out, func(a, b eval.Series) int { return compareLabels(a.Labels, b.Labels) })
	for i := 1; i < len(out); i++ {
		if sameLabels(out[i-1].Labels, out[i].Labels) {
			return nil, ErrDuplicateSeries
		}
	}
	return out, nil
}

// compareLabels orders label sets (each sorted by name) by their pairs, then by length.
func compareLabels(a, b []keyhash.Label) int {
	for i := 0; i < len(a) && i < len(b); i++ {
		if c := cmp.Compare(a[i].Name, b[i].Name); c != 0 {
			return c
		}
		if c := cmp.Compare(a[i].Value, b[i].Value); c != 0 {
			return c
		}
	}
	return cmp.Compare(len(a), len(b))
}

func sameLabels(a, b []keyhash.Label) bool { return compareLabels(a, b) == 0 }
