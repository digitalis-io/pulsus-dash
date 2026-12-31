//go:build itest

package pulsusdb

import (
	"os"
	"slices"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// itest:traceql (T06-031): what the lists of the find page rely on, asked of a real deployment with three small reads; skipped
// unless DASH_CONTRACT_PULSUSDB_URL is set. No value that is answered is shown.
func TestTraceListsContract(t *testing.T) {
	base := os.Getenv("DASH_CONTRACT_PULSUSDB_URL")
	if base == "" {
		t.Skip("DASH_CONTRACT_PULSUSDB_URL is not set")
	}
	b := testBinding(base)
	b.ScopeOrgID = os.Getenv("DASH_CONTRACT_PULSUSDB_ORG")
	c, rc := New(Options{}), rcFor(b)
	start := time.Now().Add(-10 * time.Minute)
	end := start.Add(97 * time.Second)
	// Four attributes at once, one of which no step has; both percentiles; a time that is on no whole second; lengths in us and ns.
	by := []traces.Attribute{{Key: "name"}, {Key: "kind"}, {Scope: "span", Key: "a b"}, {Key: "status"}}
	ns, comp, err := c.TraceNumbers(ctxWithin(t, 30*time.Second), rc, TraceNumbersQuery{StartNs: start.UnixNano(), EndNs: end.UnixNano(),
		Query: "{ duration > " + traces.Duration(1_500_000) + " && duration > " + traces.Duration(1_500_001) + " } | quantile_over_time(duration, .5, .95) by (" + traces.Texts(by) + ")"})
	if err != nil || len(ns) == 0 || comp.Truncated {
		t.Fatalf("%d groups, %+v, %v", len(ns), comp, err)
	}
	for _, n := range ns {
		var keys []string
		for _, l := range n.Labels {
			keys = append(keys, l.Key)
			if l.Key == "p" && (l.Type != "float" || l.Value != "0.5" && l.Value != "0.95") {
				t.Errorf("a percentile %s %s", l.Type, l.Value)
			}
		}
		if slices.Sort(keys); !slices.Equal(keys, []string{"kind", "name", "p", "status"}) || !n.Has || n.Value < 0.0014 {
			t.Errorf("labels %q, a number: %t, over the least: %t", keys, n.Has, n.Value >= 0.0014)
		}
	}
	found, err := c.TraceSearch(ctxWithin(t, 30*time.Second), rc, TraceSearchQuery{Query: "{ nestedSetParent < 0 }", StartNs: start.UnixNano(), EndNs: end.UnixNano(), Limit: 5, PerTrace: 1})
	if err != nil || len(found.Traces) == 0 {
		t.Fatalf("%+v %v", found, err)
	}
	q := TraceStepsQuery{Attributes: []traces.Attribute{{Scope: "span", Key: "a b"}}, StartNs: start.Add(-time.Hour).UnixNano(), EndNs: end.Add(time.Minute).UnixNano()}
	for _, x := range found.Traces {
		q.IDs = append(q.IDs, x.TraceID)
	}
	n := 0
	err = c.TraceSteps(ctxWithin(t, 30*time.Second), rc, q, func(x *StepsOf) {
		n++
		tree := tracefacts.NewTree(len(x.Steps), func(i int) *tracefacts.Step { return &x.Steps[i].Step })
		path := tree.Path()
		if x.Matched != len(x.Steps) || tree.MadeUp || len(path) == 0 || x.Steps[0].Values[0].Type != "" || x.Steps[0].Kind == 0 || tree.Length/1e6 < x.DurationMs {
			t.Errorf("%d of %d steps, several beginnings: %t, %d stretches, %d ns of %d ms", len(x.Steps), x.Matched, tree.MadeUp, len(path), tree.Length, x.DurationMs)
		}
	})
	if err != nil || n != len(q.IDs) {
		t.Errorf("%d of %d traces, %v", n, len(q.IDs), err)
	}
}
