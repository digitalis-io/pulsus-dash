//go:build itest

package pulsusdb

import (
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

// itest:traceql (T06-031): what the search over traces relies on, asked of a real deployment with five small reads;
// skipped unless DASH_CONTRACT_PULSUSDB_URL is set. Each question is one read, and no value that is answered is shown.
func TestTraceqlContract(t *testing.T) {
	base := os.Getenv("DASH_CONTRACT_PULSUSDB_URL")
	if base == "" {
		t.Skip("DASH_CONTRACT_PULSUSDB_URL is not set")
	}
	b := testBinding(base)
	b.ScopeOrgID = os.Getenv("DASH_CONTRACT_PULSUSDB_ORG")
	c, rc := New(Options{}), rcFor(b)
	end := time.Now().Truncate(time.Minute)
	start := end.Add(-30 * time.Minute)
	search := func(q string) (*TraceSearchResult, error) {
		return c.TraceSearch(ctxWithin(t, 30*time.Second), rc, TraceSearchQuery{Query: q, StartNs: start.UnixNano(), EndNs: end.UnixNano(), Limit: 2})
	}
	// Names in quotes are taken, those with a dot and those with a space; a pattern may begin with (?s) and have
	// alternatives. A search answers the status of its steps, an id, a time and a length.
	t.Run("names in quotes, (?s)", func(t *testing.T) {
		r, err := search(`{ resource."host.name" =~ "(?s).+" && (span."a b" = "x" || name =~ "(?s).*") } | select(status)`)
		if err != nil {
			t.Fatal(err)
		}
		if len(r.Traces) == 0 {
			t.Fatal("nothing was found")
		}
		for _, tr := range r.Traces {
			if len(tr.TraceID) != 32 || tr.StartNs < start.Add(-time.Hour).UnixNano() || tr.DurationNs <= 0 || tr.Matched == 0 || tr.Failed == FailedUnknown {
				t.Errorf("a trace without an id, time, length, steps or status: %v %v %v %v", len(tr.TraceID), tr.DurationNs, tr.Matched, tr.Failed)
			}
		}
	})
	// Every name has a first letter, so a pattern that met a part would find all of longer names.
	t.Run("a pattern meets the whole text", func(t *testing.T) {
		r, err := search(`{ name =~ "[A-Za-z/]" } | select(status)`)
		if err != nil || len(r.Traces) != 0 {
			t.Errorf("a pattern of one letter finds %v, %v", r, err)
		}
	})
	t.Run("the instrumentation scope", func(t *testing.T) {
		if _, err := search(`{ scope.x = "y" }`); kindOf(err) != KindQueryInvalid {
			t.Errorf("scope.x: %v", err)
		}
	})
	// The label of an attribute that steps lack isn't there, and a minute without steps has no value.
	t.Run("numbers", func(t *testing.T) {
		g := Grid{Start: start.UnixMilli(), End: end.UnixMilli(), Step: 60_000}
		ss, comp, err := c.TraceMetricsRange(ctxWithin(t, 30*time.Second), rc,
			TraceMetricsQuery{Query: `{ duration > 12ms } | quantile_over_time(duration, .5) by (kind, span."a b")`, Grid: g, OfSteps: true})
		if err != nil || len(ss) == 0 || comp.Truncated {
			t.Fatalf("%d series, %+v, %v", len(ss), comp, err)
		}
		for _, s := range ss {
			if !slices.Equal(s.Types, []string{"keyword", "float"}) || s.Labels[0].Name != "kind" || s.Labels[1].Name != "p" {
				t.Errorf("types %v", s.Types)
			}
			for i, v := range s.Values {
				if s.Present[i] && v < 0.012 {
					t.Errorf("a quantile of %v of steps over 12 ms", v)
				}
			}
		}
	})
	t.Run("tags", func(t *testing.T) {
		seen := map[string]bool{}
		r, err := c.TraceTags(ctxWithin(t, 30*time.Second), rc, "", func(s string) bool { seen[s] = true; return s != "intrinsic" && s != "link" })
		if err != nil || len(r.Tags) == 0 || !seen["resource"] || !seen["span"] || !seen["intrinsic"] {
			t.Fatalf("%v of scopes %v, %v", len(r.Tags), seen, err)
		}
		// A key may well begin with the word of its scope, but not all do.
		if !slices.ContainsFunc(r.Tags, func(x TraceTag) bool { return !strings.HasPrefix(x.Key, x.Scope+".") }) {
			t.Error("the keys have their scope in front")
		}
	})
}
