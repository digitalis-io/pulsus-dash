package prom

import (
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

// TestPackedQueryPlans (#888): the texts that the dashboard importer writes are planned as it expects. A selector in
// parentheses is never shown as a rate, whatever its metric is known to be, and a query packed with label_replace
// keeps its ${1} and takes picked values.
func TestPackedQueryPlans(t *testing.T) {
	types := MetricTypes{"kernel_forks": MetricCounter, "x": MetricCounter, "h_bucket": MetricHistogram}
	packed := "label_replace(label_replace(label_join((sum by (pod) (rate(x{ns=~\"$ns\"}[$__rate_interval]))\n), \"import_name\", \"\", \"pod\"), " +
		"\"import_name\", \"${1} in\", \"import_name\", \"(.*)\"), \"import_ref\", \"A\", \"\", \"\")\nor\n" +
		"label_replace(label_replace(vector(time() # now\n), \"import_name\", \"clock\", \"\", \"\"), \"import_ref\", \"B\", \"\", \"\")"
	for _, tc := range []struct {
		query string
		rated bool
	}{
		{"kernel_forks", true}, {"(kernel_forks\n)", false}, {"(kernel_forks{a=\"b\"} # all of them\n)", false},
		{"(x_total\n)", false}, {"(h_sum\n)", false}, {"(h_count\n)", false}, {"(h_bucket\n)", false}, {packed, false},
	} {
		in := Inputs{Query: tc.query, Kind: KindRange, Rate: true, StepMs: 15_000, RangeMs: 3_600_000,
			Vars: map[string]vars.Value{"ns": {Values: []string{"a.b", "c"}}}}
		p, err := Plan(in, types)
		if err != nil {
			t.Errorf("%s: %s", tc.query, err.Message)
			continue
		}
		if p.RateApplied != tc.rated || p.ValueType == ValueUnknown {
			t.Errorf("%s: rated %v, type %s", tc.query, p.RateApplied, p.ValueType)
		}
		if tc.query == packed && (!strings.Contains(p.Query, `"${1} in"`) || !strings.Contains(p.Query, `ns=~"(?-i:(?:a\\.b|c))"`)) {
			t.Errorf("packed: %s", p.Query)
		}
	}
}
