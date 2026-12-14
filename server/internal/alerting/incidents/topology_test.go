package incidents

import (
	"strconv"
	"testing"
)

// mapGraph is a Graph of undirected edges.
type mapGraph map[string][]string

func (g mapGraph) Neighbours(e string) []string { return g[e] }

func (g mapGraph) link(a, b string) {
	g[a] = append(g[a], b)
	g[b] = append(g[b], a)
}

// chain is the graph e[0]–e[1]–…–e[n-1].
func chain(es ...string) mapGraph {
	g := mapGraph{}
	for i := 1; i < len(es); i++ {
		g.link(es[i-1], es[i])
	}
	return g
}

// T16 §4.6 hops: 0 on the same entity, the breadth-first hops to the nearest within 3, -1 beyond
// 3, for no entity, and once the search visited more than 10 000 entities.
func TestGraphHops(t *testing.T) {
	h := GraphHops(chain("a", "b", "c", "d", "e"))
	for _, c := range []struct {
		e    string
		ents []string
		want int
	}{{"a", []string{"a"}, 0}, {"a", []string{"b"}, 1}, {"a", []string{"d"}, 3}, {"a", []string{"e"}, -1}, {"", []string{"a"}, -1},
		{"a", []string{"e", "c"}, 2}, {"c", []string{"zz"}, -1}} {
		if got := h(c.e, c.ents); got != c.want {
			t.Errorf("hops(%q, %v) = %d, want %d", c.e, c.ents, got, c.want)
		}
	}
	// A star: b's 10 001 leaves come before x (two hops, behind the last leaf): the search stops
	// past 10 000 visited entities.
	star := mapGraph{}
	for i := range 10001 {
		star.link("b", "l"+strconv.Itoa(i))
	}
	star.link("l10000", "x")
	if got := GraphHops(star)("b", []string{"x"}); got != -1 {
		t.Errorf("hops past the cap = %d, want -1", got)
	}
	small := mapGraph{}
	for i := range 100 {
		small.link("b", "l"+strconv.Itoa(i))
	}
	small.link("l99", "x")
	if got := GraphHops(small)("b", []string{"x"}); got != 2 {
		t.Errorf("hops under the cap = %d, want 2", got)
	}
}
