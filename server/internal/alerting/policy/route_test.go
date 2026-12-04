package policy

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"reflect"
	"slices"
	"testing"
)

var (
	propNames  = []string{"alertname", "team", "severity", "env", "region"}
	propValues = []string{"", "a", "b", "crit", "warn", "dev1", "prod"}
	propRegex  = []string{"a|b", "dev.*", "crit|warn", ".+", "(?i)PROD", "[a-c]"}
	propOps    = []string{"=", "!=", "=~", "!~"}
)

// randomTree is a tree of at most 40 routes and depth 5, with regexes.
func randomTree(r *rand.Rand) Tree {
	budget := 1 + r.IntN(40)
	var gen func(depth int) []Route
	gen = func(depth int) []Route {
		if depth > 5 || budget == 0 {
			return []Route{}
		}
		var out []Route
		for n := r.IntN(4); n > 0 && budget > 0; n-- {
			budget--
			rt := Route{Name: fmt.Sprintf("n%d", budget), Continue: r.IntN(3) == 0, Matchers: []Matcher{}}
			for m := r.IntN(3); m > 0; m-- {
				op := propOps[r.IntN(len(propOps))]
				v := propValues[r.IntN(len(propValues))]
				if op == "=~" || op == "!~" {
					v = propRegex[r.IntN(len(propRegex))]
				}
				rt.Matchers = append(rt.Matchers, Matcher{Name: propNames[r.IntN(len(propNames))], Op: op, Value: v})
			}
			if r.IntN(3) == 0 {
				rcv := []string{"cp-a", "cp-b"}[r.IntN(2)]
				rt.Receiver = &rcv
			}
			if r.IntN(3) == 0 {
				gb := []string{propNames[r.IntN(len(propNames))]}
				if r.IntN(4) == 0 {
					gb = []string{AllLabels}
				}
				rt.GroupBy = &gb
			}
			if r.IntN(4) == 0 {
				w := []string{"0s", "30s", "1m"}[r.IntN(3)]
				rt.GroupWait = &w
			}
			rt.Routes = gen(depth + 1)
			out = append(out, rt)
		}
		if out == nil {
			out = []Route{}
		}
		return out
	}
	gb := []string{"alertname"}
	return Tree{Settings: Settings{GroupBy: &gb}, Routes: gen(1)}
}

func randomLabels(r *rand.Rand) map[string]string {
	out := map[string]string{}
	for _, n := range propNames {
		if v := propValues[r.IntN(len(propValues))]; v != "" {
			out[n] = v
		}
	}
	return out
}

// shuffled is a copy of m built in a random insertion order.
func shuffled(r *rand.Rand, m map[string]string) map[string]string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	r.Shuffle(len(keys), func(i, j int) { keys[i], keys[j] = keys[j], keys[i] })
	out := make(map[string]string, len(m))
	for _, k := range keys {
		out[k] = m[k]
	}
	return out
}

// ids lists every node's id, depth-first.
func ids(c *Compiled, t Tree) []string {
	var out []string
	var walk func(rs []Route, path []int)
	walk = func(rs []Route, path []int) {
		for i := range rs {
			p := append(append([]int(nil), path...), i)
			out = append(out, c.idAt(p))
			walk(rs[i].Routes, p)
		}
	}
	walk(t.Routes, nil)
	return out
}

// TestRouteDeterministicProperty: for seeds 1 to 2 000, a random tree routes 20 random label
// sets to the same trace after a JSON round trip of the tree, with the labels shuffled and over
// three calls; adding a sibling with a fresh matcher set changes no other node's id.
func TestRouteDeterministicProperty(t *testing.T) {
	for seed := uint64(1); seed <= 2000; seed++ {
		r := rand.New(rand.NewPCG(seed, 575)) //nolint:gosec // reproducible random trees, not a secret
		tree := randomTree(r)
		c, fe := Compile(tree, 1)
		if fe != nil {
			t.Fatalf("seed %d: compile: %v", seed, fe)
		}
		raw, err := json.Marshal(tree)
		if err != nil {
			t.Fatal(err)
		}
		back, fe := ParseTree(raw)
		if fe != nil {
			t.Fatalf("seed %d: round trip: %v (%s)", seed, fe, raw)
		}
		c2, fe := Compile(back, 1)
		if fe != nil {
			t.Fatalf("seed %d: compile after round trip: %v", seed, fe)
		}
		for i := range 20 {
			labels := randomLabels(r)
			want := c.Route(labels)
			if len(want.Matches) == 0 {
				t.Fatalf("seed %d: no match (the root matches every alert)", seed)
			}
			for k := range 3 {
				got := c2.Route(shuffled(r, labels))
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("seed %d labels %d call %d: trace differs:\n%+v\n%+v", seed, i, k, got, want)
				}
			}
		}
		before := ids(c, tree)
		fresh := Route{Name: "fresh", Matchers: []Matcher{{Name: "fresh", Op: "=", Value: fmt.Sprint(seed)}}, Routes: []Route{}}
		grown := tree
		grown.Routes = append(append([]Route(nil), tree.Routes...), fresh)
		g, fe := Compile(grown, 2)
		if fe != nil {
			t.Fatalf("seed %d: grown: %v", seed, fe)
		}
		after := ids(g, grown)
		if !slices.Equal(after[:len(after)-1], before) {
			t.Fatalf("seed %d: a fresh sibling changed other ids:\n%v\n%v", seed, before, after)
		}
	}
}
