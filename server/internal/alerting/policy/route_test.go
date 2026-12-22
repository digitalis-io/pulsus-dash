package policy

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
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

// TestRouteIncidentMatch (#694 §3.2): a node grouping by incident matches with Incident set, an
// empty group key and a zero hash (the dispatcher keys it); a child grouping by job routes as
// before.
func TestRouteIncidentMatch(t *testing.T) {
	raw := `{"groupBy":["@incident"],"routes":[{"matchers":[{"name":"team","op":"=","value":"db"}],"groupBy":["job"],"routes":[]}]}`
	tree, fe := ParseTree([]byte(raw))
	if fe != nil {
		t.Fatal(fe)
	}
	c, fe := Compile(tree, 1)
	if fe != nil {
		t.Fatal(fe)
	}
	if !c.Root().Incident || !c.HasIncident() {
		t.Fatalf("root Incident %v, HasIncident %v, want both true", c.Root().Incident, c.HasIncident())
	}
	m := c.Route(map[string]string{"alertname": "A", "job": "api"}).Matches
	if len(m) != 1 || !m[0].Incident || m[0].GroupKey != "" || m[0].GroupHash != ([32]byte{}) || len(m[0].GroupLabels) != 0 {
		t.Fatalf("root match %+v, want Incident with key \"\", zero hash, no labels", m)
	}
	m = c.Route(map[string]string{"team": "db", "job": "api"}).Matches
	want := GroupKey(DefaultRef, map[string]string{"job": "api"})
	if len(m) != 1 || m[0].Incident || m[0].GroupKey != want || m[0].GroupHash != GroupHash(want) {
		t.Fatalf("child match %+v, want the job group %s", m, want)
	}
	plain, _ := Compile(Builtin(), 0)
	if plain.HasIncident() {
		t.Error("the built-in tree has an incident node")
	}
}

// TestIncidentKeys (#694 §3.2): the incident and rule keys, and their parse.
func TestIncidentKeys(t *testing.T) {
	inc := uuid.MustParse("0193a000-0000-7000-8000-000000000001")
	rule := uuid.MustParse("0193a000-0000-7000-8000-000000000002")
	k := IncidentKey("cp-a", inc)
	if k != "r1|cp-a|@incident="+inc.String() {
		t.Fatalf("IncidentKey = %q", k)
	}
	if got, ok := ParseIncidentKey(k); !ok || got != inc {
		t.Errorf("ParseIncidentKey(%q) = %v, %v; want %v", k, got, ok, inc)
	}
	if got, ok := ParseIncidentKey(IncidentKey(DefaultRef, inc)); !ok || got != inc {
		t.Errorf("ParseIncidentKey(@default key) = %v, %v", got, ok)
	}
	r := RuleKey("cp-a", rule)
	if r != "r1|cp-a|@rule="+rule.String() {
		t.Fatalf("RuleKey = %q", r)
	}
	for _, k := range []string{r, GroupKey("cp-a", map[string]string{"incident": inc.String()}), GroupKey("cp-a", nil),
		`default:{rule="` + rule.String() + `"}`, "r1|cp-a|@incident=not-a-uuid", "r1|cp-a|@incident=" + inc.String() + "x", ""} {
		if _, ok := ParseIncidentKey(k); ok {
			t.Errorf("ParseIncidentKey(%q) parsed, want refused", k)
		}
	}
	if strings.Contains(k, "|{") || strings.Contains(r, "|{") {
		t.Error("an incident or rule key contains |{ (a label key's form)")
	}
}

// TestTraceAt (#764 §3.1): each step's and each match's place leads to its node, among siblings
// with equal matchers and three levels down.
func TestTraceAt(t *testing.T) {
	same := `"matchers":[{"name":"team","op":"=","value":"a"}]`
	c := compileRaw(t, `{"routes":[{`+same+`,"continue":true},{`+same+`,"routes":[{"matchers":[{"name":"x","op":"=","value":"1"}]},{"matchers":[],"routes":[{`+same+`}]}]},{`+same+`}]}`, 1)
	tr := c.Route(map[string]string{"team": "a"})
	var got []string
	for _, s := range tr.Steps {
		if id := c.idAt(s.At); id != s.RouteID {
			t.Errorf("step at %v is %s, want %s", s.At, id, s.RouteID)
		}
		if len(s.At) != s.Depth {
			t.Errorf("step at %v has depth %d", s.At, s.Depth)
		}
		got = append(got, fmt.Sprint(s.At))
	}
	if want := "[] [0] [1] [1 0] [1 1] [1 1 0] [2]"; strings.Join(got, " ") != want {
		t.Errorf("steps %v, want %s", got, want)
	}
	if len(tr.Matches) != 2 || !slices.Equal(tr.Matches[1].Node.At, []int{1, 1, 0}) {
		t.Errorf("matches %+v, want [0] and [1 1 0]", tr.Matches)
	}
}

// TestTraceAbsentLabel (#764 review): a matcher on a label the alert does not have fails with a null
// value: no severity, or any other label, is assumed.
func TestTraceAbsentLabel(t *testing.T) {
	c := compileRaw(t, `{"routes":[{"matchers":[{"name":"severity","op":"=","value":"SEV1"}]}]}`, 1)
	f := c.Route(map[string]string{"team": "a"}).Steps[1].Failed
	if f == nil || f.Value != nil {
		t.Errorf("failed %+v, want the matcher with no value", f)
	}
}
