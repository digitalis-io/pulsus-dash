package overlays

import (
	"reflect"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
)

// exploreHashes is the client's exploreHashes: the query hashed under each ref A–D.
func exploreHashes(t *testing.T, lang, text string) map[string]bool {
	t.Helper()
	out := map[string]bool{}
	for _, ref := range []string{"A", "B", "C", "D"} {
		h, err := alertlinks.QueryHash([]alertlinks.Query{{Ref: ref, Lang: lang, Text: text}}, []string{ref})
		if err != nil {
			t.Fatal(err)
		}
		out[h] = true
	}
	return out
}

// TestMatchRule (#647 Table §4.3; ALR-040, T16-032): Explore (tenant a, promql T) against each
// rule: the refs matched, by hash and tenant binding only.
func TestMatchRule(t *testing.T) {
	const tq = `sum(rate(http_requests_total{job="checkout",code=~"5.."}[5m]))`
	want := exploreHashes(t, "promql", tq)
	q := func(ref, lang, text string) alertlinks.Query {
		return alertlinks.Query{Ref: ref, Lang: lang, Text: text}
	}
	rows := []struct {
		name               string
		qs                 []alertlinks.Query
		tenant, defaultArg string
		match              []string
	}{
		{"A T, no tenant, a first", []alertlinks.Query{q("A", "promql", tq)}, "", "a", []string{"A"}},
		{"A T, tenant a", []alertlinks.Query{q("A", "promql", tq)}, "a", "b", []string{"A"}},
		{"A X, B T, condition B", []alertlinks.Query{q("A", "promql", "up"), q("B", "promql", tq)}, "", "a", []string{"B"}},
		{"A T, B U, C A / B", []alertlinks.Query{q("A", "promql", tq), q("B", "promql", "up"), q("C", "expression", "A / B")}, "", "a", []string{"A"}},
		{"A T and D T", []alertlinks.Query{q("D", "promql", tq), q("A", "promql", tq)}, "", "a", []string{"A", "D"}},
		{"A T, tenant b", []alertlinks.Query{q("A", "promql", tq)}, "b", "a", nil},
		{"A T, no tenant, b first", []alertlinks.Query{q("A", "promql", tq)}, "", "b", nil},
		{"A T logql", []alertlinks.Query{q("A", "logql", tq)}, "", "a", nil},
		{"A T with a variable", []alertlinks.Query{q("A", "promql", `sum(rate(http_requests_total{job="$job",code=~"5.."}[5m]))`)}, "", "a", nil},
		{"A T plus a space", []alertlinks.Query{q("A", "promql", tq+" ")}, "", "a", nil},
		{"C naming a missing D", []alertlinks.Query{q("A", "promql", tq), q("C", "expression", "A / D")}, "", "a", []string{"A"}},
	}
	for _, r := range rows {
		t.Run(r.name, func(t *testing.T) {
			got := MatchRule(r.qs, r.tenant, "a", r.defaultArg, want)
			if !reflect.DeepEqual(got, r.match) {
				t.Errorf("MatchRule = %v, want %v", got, r.match)
			}
		})
	}
}
