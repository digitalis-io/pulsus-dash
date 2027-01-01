//go:build itest

package pulsusdb

import (
	"maps"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// itest:traceql (T06-031): what the lists of the find page rely on, asked of a real deployment with a few small reads; skipped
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
	ns, comp, err := c.TraceNumbers(ctxWithin(t, 30*time.Second), rc, TraceNumbersQuery{StartNs: start.UnixNano(), EndNs: end.UnixNano(),
		Query: `{ duration > 1500us && duration > 1500001ns } | quantile_over_time(duration, .5, .95) by (name, kind, span."a b", status)`})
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
	q := TraceStepsQuery{Attributes: []func(string) bool{named("a b")}, StartNs: start.Add(-time.Hour).UnixNano(), EndNs: end.Add(time.Minute).UnixNano()}
	ids := []string{}
	for _, x := range found.Traces {
		ids = append(ids, x.TraceID)
	}
	q.Traces, q.Query = len(ids), `{ trace:id =~ "`+strings.Join(ids, "|")+`" } | select(span:parentID, name, kind, status, span."a b")`
	n := 0
	comp, err = c.TraceSteps(ctxWithin(t, 30*time.Second), rc, q, func(x *StepsOf) {
		n++
		tree := tracefacts.NewTree(len(x.Steps), func(i int) *tracefacts.Step { return &x.Steps[i].Step })
		path := tree.Path()
		if x.Matched != len(x.Steps) || tree.MadeUp || len(path) == 0 || x.Steps[0].Values[0].Type != "" || x.Steps[0].Kind == 0 || tree.Length/1e6 < x.DurationMs {
			t.Errorf("%d of %d steps, several beginnings: %t, %d stretches, %d ns of %d ms", len(x.Steps), x.Matched, tree.MadeUp, len(path), tree.Length, x.DurationMs)
		}
	})
	if err != nil || n != len(ids) || comp.Truncated {
		t.Errorf("%d of %d traces, %+v, %v", n, len(ids), comp, err)
	}
	// An attribute that some steps of a trace have and some don't: each step is counted once, those without it in groups that say so, by a
	// missing label or by the text "nil".
	for _, x := range found.Traces {
		tr, err := c.Trace(ctxWithin(t, 30*time.Second), rc, TraceQuery{ID: x.TraceID, AtMs: x.StartNs / 1e6})
		if err != nil || tr.Cut != "" {
			t.Fatalf("a whole trace: %v", err)
		}
		have := map[string]int{}
		var d TraceDetail
		first, last := tr.Step(0).Start, int64(0)
		for i := range tr.Len() {
			first, last = min(first, tr.Step(i).Start), max(last, tr.Step(i).Start)
			tr.Detail(i, &d)
			for _, a := range d.Attrs {
				if a.Type != 'x' && plainName.MatchString(string(tr.Key(a.Key))) {
					have[string(tr.Key(a.Key))]++
				}
			}
		}
		keys := slices.Sorted(maps.Keys(have))
		at := slices.IndexFunc(keys, func(k string) bool { return have[k] < tr.Len() && CheckReserved("", k) == nil })
		if at < 0 {
			continue
		}
		ns, _, err := c.TraceNumbers(ctxWithin(t, 30*time.Second), rc, TraceNumbersQuery{StartNs: first, EndNs: last + 1,
			Query: `{ trace:id = "` + x.TraceID + `" } | count_over_time() by (span.` + keys[at] + `)`})
		if err != nil {
			t.Fatal(err)
		}
		with, without, text := 0, 0, false
		for _, n := range ns {
			v, labelled := n.Label(named("span." + keys[at]))
			if labelled && v != (TraceValue{"string", "nil"}) {
				with += int(n.Value)
				continue
			}
			without, text = without+int(n.Value), text || labelled
		}
		t.Logf("steps without the attribute have the text nil: %t", text)
		if with != have[keys[at]] || without != tr.Len()-with {
			t.Errorf("%d steps with the attribute and %d without it; the trace has %d of %d", with, without, have[keys[at]], tr.Len())
		}
		return
	}
	t.Log("no trace has an attribute on some of its steps alone")
}

// plainName is a key that needs no quotes in a query.
var plainName = regexp.MustCompile(`^[a-z_]+(\.[a-z_]+)*$`)
