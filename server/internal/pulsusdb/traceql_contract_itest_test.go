//go:build itest

package pulsusdb

import (
	"errors"
	"math"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

// itest:traceql (T06-031): what the search over traces relies on, asked of a real deployment with a few small reads;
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
	search := func(q string, limit int) (*TraceSearchResult, error) {
		return c.TraceSearch(ctxWithin(t, 30*time.Second), rc, TraceSearchQuery{Query: q, StartNs: start.UnixNano(), EndNs: end.UnixNano(), Limit: limit, Status: true})
	}
	// Names in quotes are taken, those with a dot and those with a space; a pattern may begin with (?s) and have
	// alternatives. A search answers the status of its steps, an id, a time and a length.
	t.Run("names in quotes, (?s)", func(t *testing.T) {
		r, err := search(`{ resource."host.name" =~ "(?s).+" && (span."a b" = "x" || name =~ "(?s).*") } | select(status)`, 2)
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
	// Every name has a first letter, so a pattern that met a part would find all of longer names. The most traces that the
	// API gives are asked for with one more, and the source takes that number.
	t.Run("a pattern meets the whole text", func(t *testing.T) {
		r, err := search(`{ name =~ "[A-Za-z/]" } | select(status)`, MaxTraceLimit)
		if err != nil || len(r.Traces) != 0 {
			t.Errorf("a pattern of one letter finds %v, %v", r, err)
		}
	})
	// A line feed ends a string with a fault: the error stands at the string, before the scope is read. The scope alone was refused,
	// too, and so was a comment by `//` (asked on 2026-12-31).
	t.Run("a line feed in a string", func(t *testing.T) {
		const q = "{ .zzz = \"a\nb\" && scope.x = \"y\" }"
		_, err := search(q, 1)
		var pe *Error
		if !errors.As(err, &pe) || pe.Kind != KindQueryInvalid || pe.Position == nil || pe.Position.Offset != strings.Index(q, `"`) {
			t.Errorf("a line feed in a string: %v", err)
		}
	})
	// The label of an attribute that steps lack isn't there, and a minute without steps has no value.
	t.Run("numbers", func(t *testing.T) {
		g := Grid{Start: start.UnixMilli(), End: end.UnixMilli(), Step: 60_000}
		ss, comp, err := c.TraceMetricsRange(ctxWithin(t, 30*time.Second), rc,
			TraceMetricsQuery{Query: `{ duration > 12ms } | quantile_over_time(duration, .5) by (kind, span."a b")`, Grid: g, OfSteps: true, Time: true})
		if err != nil || len(ss) == 0 || comp.Truncated {
			t.Fatalf("%d series, %+v, %v", len(ss), comp, err)
		}
		least := math.Inf(1)
		for _, s := range ss {
			if !slices.Equal(s.Types, []string{"keyword", "float"}) || s.Labels[0].Name != "kind" || s.Labels[1].Name != "p" {
				t.Errorf("types %v", s.Types)
			}
			for i, v := range s.Values {
				// Durations are counted in doublings, from 8.192 to 16.384 ms here, and a percentile is worked out within one.
				if s.Present[i] && v < 0.008192 {
					t.Errorf("a quantile of %v of steps over 12 ms", v)
				}
				if s.Present[i] {
					least = min(least, v)
				}
			}
		}
		t.Logf("the least median of steps over 12 ms: %v s", least)
	})
	// "Isn't" a text finds no number: the client's judge, the made-up source and wire/fixtures/traceql/meaning.json have it so.
	t.Run("a number and != with a text", func(t *testing.T) {
		const numbers = `span.http.response.status_code >= 0`
		r, err := search("{ "+numbers+" }", 1)
		if err != nil {
			t.Fatal(err)
		}
		if len(r.Traces) == 0 {
			t.Skip("no step has a number there")
		}
		if r, err = search("{ "+numbers+` && span.http.response.status_code != "x" }`, 1); err != nil || len(r.Traces) != 0 {
			t.Errorf("numbers that aren't a text are found: %v, %v", r, err)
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
