//go:build itest

package pulsusdb

import (
	"errors"
	"os"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// itest:traceql, one trace (T06-031): four small reads of a real deployment; skipped unless DASH_CONTRACT_PULSUSDB_URL is
// set. Nothing that is answered is shown but numbers.
func TestTraceOneContract(t *testing.T) {
	base := os.Getenv("DASH_CONTRACT_PULSUSDB_URL")
	if base == "" {
		t.Skip("DASH_CONTRACT_PULSUSDB_URL is not set")
	}
	b := testBinding(base)
	b.ScopeOrgID = os.Getenv("DASH_CONTRACT_PULSUSDB_ORG")
	c, rc := New(Options{}), rcFor(b)
	end := time.Now().Add(-5 * time.Minute).Truncate(time.Minute)
	found, err := c.TraceSearch(ctxWithin(t, 30*time.Second), rc, TraceSearchQuery{Query: `{ nestedSetParent < 0 } | select(status)`,
		StartNs: end.Add(-10 * time.Minute).UnixNano(), EndNs: end.UnixNano(), Limit: 1, Status: true})
	if err != nil || len(found.Traces) == 0 {
		t.Fatalf("no trace to read: %v", err)
	}
	one := found.Traces[0]
	read := func(id string, at int64) (*Trace, error) {
		return c.Trace(ctxWithin(t, 40*time.Second), rc, TraceQuery{ID: id, AtMs: at})
	}
	// With its time and without it, the trace is the same, and nothing of it is of a form that isn't known.
	with, err := read(one.TraceID, one.StartNs/1e6)
	if err != nil {
		t.Fatal(err)
	}
	without, err := read(one.TraceID, -1)
	if err != nil {
		t.Fatal(err)
	}
	if with.Len() != without.Len() || with.Completeness.Truncated || len(with.Completeness.Warnings) != 0 {
		t.Errorf("%d steps with its time, %d without; %v", with.Len(), without.Len(), with.Completeness.Warnings)
	}
	tree := tracefacts.NewTree(with.Len(), with.Step)
	kinds, attrs, homeless := map[uint8]int{}, 0, 0
	var d TraceDetail
	for i := range with.Len() {
		with.Detail(i, &d)
		attrs += len(d.Attrs)
		kinds[with.Step(i).Kind]++
		if with.Resource(i) < 0 {
			homeless++
		}
	}
	t.Logf("%d steps of kinds %v in %d resources, %d attributes, %d bytes kept; several beginnings: %t; %d stretches; it began %v after the search says, and took %v of %v",
		with.Len(), kinds, with.Resources(), attrs, with.Kept(), tree.MadeUp, len(tree.Path()), time.Duration(tree.Start-one.StartNs), time.Duration(tree.Length), time.Duration(one.DurationNs))
	if homeless > 0 || attrs == 0 || tree.Start/1e6 != one.StartNs/1e6 {
		t.Errorf("%d steps without a resource, %d attributes, begins %v apart", homeless, attrs, time.Duration(tree.Start-one.StartNs))
	}
	if _, err := read("00000000000000000000000000000001", -1); !errors.Is(err, ErrNoTrace) {
		t.Errorf("one that isn't there: %v", err)
	}
}
