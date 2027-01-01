package tracegen

import (
	"net/url"
	"testing"
)

// One number a group is of the time asked for and nothing beside it, unlike a line, whose slices are whole steps; for some
// attributes a step without one says "nil". Both are as the source was seen to answer.
func TestServeWholeNumbers(t *testing.T) {
	type answer struct {
		Series []struct {
			Labels []struct {
				Key   string
				Value map[string]any
			}
			Value float64
		}
	}
	from, to := "1798696812345000000", "1798697412345000000"
	sum := func(q string) (n float64) {
		for _, s := range into[answer](t, "metrics/query", url.Values{"q": {q}, "start": {from}, "end": {to}}).Series {
			n += s.Value
		}
		return n
	}
	matched := 0
	for _, tr := range into[found](t, "search", url.Values{"q": {"{ }"}, "limit": {"1000"}, "start": {from}, "end": {to}}).Traces {
		matched += tr.SpanSets[0].Matched
	}
	if n := sum("{ } | count_over_time() by (name)"); matched == 0 || int(n) != matched {
		t.Errorf("%v steps, a search finds %d", n, matched)
	}
	both := map[any]float64{}
	for _, s := range into[answer](t, "metrics/query", url.Values{"q": {"{ } | count_over_time() by (span.http.request.method)"}, "start": {from}, "end": {to}}).Series {
		both[s.Labels[0].Value["stringValue"]] += s.Value
	}
	if both["nil"] == 0 || both["POST"] == 0 || len(both) != 3 {
		t.Errorf("%v", both)
	}
	sides := map[any]float64{}
	for _, s := range into[answer](t, "metrics/query", url.Values{"q": {"{ } | compare({ kind = server }, 1, 1798696900000000000, 1798697412345000000)"}, "start": {from}, "end": {to}}).Series {
		if s.Labels[1].Key == "kind" {
			sides[s.Labels[0].Value["stringValue"]] = s.Value
		}
	}
	if n := sides["selection_total"] + sides["baseline_total"]; int(n) != matched || sides["selection_total"] == 0 {
		t.Errorf("%v of %d", sides, matched)
	}
}
