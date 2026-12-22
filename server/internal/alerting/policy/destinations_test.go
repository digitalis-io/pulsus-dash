package policy

import (
	"context"
	"fmt"
	"maps"
	"math/rand/v2"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// refTarget is a node's target with every reference live.
func refTarget(n *Node) string {
	if n.Owner {
		return OwnerRef(n.Ref)
	}
	return n.Ref
}

// TestRulePlacements (#764 §3.1): the nodes a rule's alerts are or may be placed at, by place, with
// certain only through labels the rule fixes, and the unknown labels that decide it.
func TestRulePlacements(t *testing.T) {
	nested := `{"routes":[
		{"matchers":[{"name":"team","op":"=","value":"a"}],"routes":[
			{"matchers":[{"name":"severity","op":"=","value":"SEV1"}]},
			{"matchers":[{"name":"service","op":"=~","value":"api.*"}],"continue":true},
			{"matchers":[{"name":"service","op":"!~","value":"db"}]}]},
		{"matchers":[{"name":"team","op":"!=","value":"b"}],"continue":true},
		{"matchers":[{"name":"alertname","op":"=","value":"Slow"}]}]}`
	state := `{"routes":[{"matchers":[{"name":"pulsus_state","op":"=","value":"firing"}]}]}`
	uid := `{"routes":[{"matchers":[{"name":"pulsus_rule_uid","op":"=","value":"r1"}]}]}`
	for _, c := range []struct {
		name, tree string
		rule       RuleIn
		want       string
		depends    []string
	}{
		{"fixed, severity from the rule", nested, RuleIn{UID: "r1", Title: "Slow", Severity: "SEV1", Labels: map[string]string{"team": "a"}}, "[0 0]!", nil},
		{"severity from its label", nested, RuleIn{UID: "r1", Title: "Slow", Severity: "SEV1", Labels: map[string]string{"team": "a", "severity": "SEV3"}},
			"[0] [0 1] [0 2]", []string{"service"}},
		{"both regexes known", nested, RuleIn{Title: "Slow", Severity: "SEV2", Labels: map[string]string{"team": "a", "service": "api-1"}}, "[0 1]! [0 2]!", nil},
		{"team unknown", nested, RuleIn{Title: "Slow", Severity: "SEV1"}, "[] [0 0] [1] [2]", []string{"team"}},
		{"team contradicts", nested, RuleIn{Title: "Fast", Severity: "SEV1", Labels: map[string]string{"team": "b"}}, "[]!", nil},
		{"continue", nested, RuleIn{Title: "Slow", Severity: "SEV1", Labels: map[string]string{"team": "c"}}, "[1]! [2]!", nil},
		{"an empty title", nested, RuleIn{Severity: "SEV1", Labels: map[string]string{"team": "b"}}, "[] [2]", []string{"alertname"}},
		{"an empty severity", nested, RuleIn{Title: "Slow", Labels: map[string]string{"team": "a", "service": "db"}}, "[0] [0 0]", []string{"severity"}},
		{"a spec label pulsus_state", state, RuleIn{Title: "Slow", Labels: map[string]string{"pulsus_state": "firing"}}, "[] [0]", []string{"pulsus_state"}},
		{"no uid", uid, RuleIn{Title: "Slow"}, "[] [0]", []string{"pulsus_rule_uid"}},
		{"its uid", uid, RuleIn{UID: "r1", Title: "Slow"}, "[0]!", nil},
	} {
		at, depends := compileRaw(t, c.tree, 1).RulePlacements(c.rule)
		var got []string
		for _, p := range at {
			s := fmt.Sprint(p.Node.At)
			if p.Certain {
				s += "!"
			}
			got = append(got, s)
		}
		if strings.Join(got, " ") != c.want || !slices.Equal(depends, c.depends) {
			t.Errorf("%s: placed at %v by %v, want %s by %v", c.name, got, depends, c.want, c.depends)
		}
	}
}

// The random trees and rules of the property tests: few names and values, so that matchers meet.
var (
	rndNames  = []string{"team", "service", "severity", "env"}
	rndValues = []string{"a", "b", "c"}
	rndRefs   = []string{"p", "q", "r"}
)

func rndMatcher(r *rand.Rand) Matcher {
	m := Matcher{Name: rndNames[r.IntN(len(rndNames))], Op: []string{"=", "=", "!=", "=~", "!~"}[r.IntN(5)], Value: rndValues[r.IntN(3)]}
	if strings.HasSuffix(m.Op, "~") && r.IntN(2) == 0 {
		m.Value = "a|b"
	}
	return m
}

func rndRoute(r *rand.Rand, depth int) Route {
	out := Route{Matchers: []Matcher{}, Continue: r.IntN(3) == 0, Routes: []Route{}}
	for range r.IntN(3) {
		out.Matchers = append(out.Matchers, rndMatcher(r))
	}
	if r.IntN(3) > 0 {
		out.Receiver = &rndRefs[r.IntN(3)]
	}
	if r.IntN(8) == 0 {
		yes := true
		out.OwnerOfOrigin = &yes
	}
	if depth < 3 {
		for range r.IntN(3) {
			out.Routes = append(out.Routes, rndRoute(r, depth+1))
		}
	}
	return out
}

func rndTree(r *rand.Rand) Tree {
	gb := []string{IncidentGroup}
	t := Tree{Settings: Settings{GroupBy: &gb}, Routes: []Route{}}
	for range 1 + r.IntN(4) {
		t.Routes = append(t.Routes, rndRoute(r, 1))
	}
	return t
}

func cloneRoutes(rs []Route) []Route {
	out := make([]Route, len(rs))
	for i, x := range rs {
		x.Matchers, x.Routes = slices.Clone(x.Matchers), cloneRoutes(x.Routes)
		out[i] = x
	}
	return out
}

// rndChange changes one thing in a clone of t.
func rndChange(r *rand.Rand, t Tree) Tree {
	t.Routes = cloneRoutes(t.Routes)
	list := &t.Routes
	for {
		i := 0
		if len(*list) > 0 {
			i = r.IntN(len(*list))
			if len((*list)[i].Routes) > 0 && r.IntN(2) == 0 {
				list = &(*list)[i].Routes
				continue
			}
		}
		switch k := r.IntN(8); {
		case k == 0 || len(*list) == 0:
			*list = slices.Insert(*list, i, rndRoute(r, 3))
		case k == 1:
			*list = slices.Delete(*list, i, i+1)
		case k == 2:
			j := r.IntN(len(*list))
			(*list)[i], (*list)[j] = (*list)[j], (*list)[i]
		case k == 3:
			(*list)[i].Continue = !(*list)[i].Continue
		case k == 4:
			(*list)[i].Receiver = &rndRefs[r.IntN(3)]
		case k == 5:
			own := r.IntN(2) == 0
			(*list)[i].OwnerOfOrigin = &own
		case k == 6:
			t.Receiver = &rndRefs[r.IntN(3)]
		default:
			(*list)[i].Matchers = append((*list)[i].Matchers[:max(0, len((*list)[i].Matchers)-1)], rndMatcher(r))
		}
		return t
	}
}

func rndRule(r *rand.Rand) RuleIn {
	out := RuleIn{UID: "r1", Title: "T", Labels: map[string]string{}}
	for _, n := range rndNames {
		if r.IntN(2) == 0 {
			out.Labels[n] = rndValues[r.IntN(3)]
		}
	}
	if r.IntN(2) == 0 {
		out.Severity = rndValues[r.IntN(3)]
	}
	return out
}

// everyAlert calls f with the labels of every alert the rule can send: each unknown label takes
// every value, one no matcher names, or is missing.
func everyAlert(rule RuleIn, f func(map[string]string)) {
	known := rule.known()
	var free []string
	for _, n := range rndNames {
		if _, ok := known[n]; !ok {
			free = append(free, n)
		}
	}
	var walk func(i int, l map[string]string)
	walk = func(i int, l map[string]string) {
		if i == len(free) {
			f(l)
			return
		}
		walk(i+1, l)
		for _, v := range append([]string{"z"}, rndValues...) {
			x := maps.Clone(l)
			x[free[i]] = v
			walk(i+1, x)
		}
	}
	walk(0, known)
}

func compileTree(t testing.TB, tr Tree) *Compiled {
	t.Helper()
	c, fe := Compile(tr, 1)
	if fe != nil {
		t.Fatalf("compile: %v", fe)
	}
	return c
}

// TestPlacementsAgreeWithRoute: over 2,000 random trees and rules, whatever Route matches for an
// alert of the rule is a placement, and if all placements are certain the two sets are equal.
func TestPlacementsAgreeWithRoute(t *testing.T) {
	r := rand.New(rand.NewPCG(764, 1)) //nolint:gosec // a seeded test
	certain := 0
	for i := range 2000 {
		c, rule := compileTree(t, rndTree(r)), rndRule(r)
		at, depends := c.RulePlacements(rule)
		placed := map[string]bool{}
		for _, p := range at {
			placed[p.Node.ID] = p.Certain
		}
		if allCertain(at) {
			certain++
		}
		if allCertain(at) != (len(depends) == 0) {
			t.Fatalf("tree %d: certain %v, depends on %v", i, allCertain(at), depends)
		}
		everyAlert(rule, func(l map[string]string) {
			ms := c.Route(l).Matches
			for _, m := range ms {
				if _, ok := placed[m.Node.ID]; !ok {
					t.Fatalf("tree %d: %v goes to %v, no placement of %+v", i, l, m.Node.At, rule)
				}
			}
			for id, sure := range placed {
				if sure && !slices.ContainsFunc(ms, func(m Match) bool { return m.Node.ID == id }) {
					t.Fatalf("tree %d: %v does not reach %s, which is certain", i, l, id)
				}
			}
			if allCertain(at) && len(ms) != len(at) {
				t.Fatalf("tree %d: %d matches, %d certain placements", i, len(ms), len(at))
			}
		})
	}
	if certain < 200 || certain > 1800 {
		t.Errorf("%d of 2000 rules are certain: the trees do not test both", certain)
	}
}

// TestRuleMovesNeverMissed: over 2,000 random trees, each changed at random, a rule any of whose
// alerts Route sends to other targets is listed; it is Moved only if all of its alerts are sent
// elsewhere; and one whose placements are all certain with equal targets is not listed.
func TestRuleMovesNeverMissed(t *testing.T) {
	r := rand.New(rand.NewPCG(764, 2)) //nolint:gosec // a seeded test
	count := map[Move]int{}
	certainSame := 0
	for i := range 2000 {
		tr := rndTree(r)
		now, next, rule := compileTree(t, tr), compileTree(t, rndChange(r, tr)), rndRule(r)
		got := RuleMoves(now, next, rule, refTarget)
		count[got]++
		targets := func(c *Compiled, l map[string]string) []string {
			var ps []Placement
			for _, m := range c.Route(l).Matches {
				ps = append(ps, Placement{Node: m.Node})
			}
			return targetsOf(ps, refTarget)
		}
		some, every := false, true
		everyAlert(rule, func(l map[string]string) {
			differ := !slices.Equal(targets(now, l), targets(next, l))
			some, every = some || differ, every && differ
		})
		if some && got == MoveNone {
			t.Fatalf("tree %d: an alert of %+v moves, the rule is not listed", i, rule)
		}
		if got == Moved && !every {
			t.Fatalf("tree %d: %+v is moved, but not every alert of it moves", i, rule)
		}
		a, _ := now.RulePlacements(rule)
		b, _ := next.RulePlacements(rule)
		if allCertain(a) && allCertain(b) && slices.Equal(targetsOf(a, refTarget), targetsOf(b, refTarget)) {
			certainSame++
			if got != MoveNone {
				t.Fatalf("tree %d: %+v surely stays, listed as %v", i, rule, got)
			}
		}
	}
	if count[Moved] < 50 || count[MayMove] < 50 || count[MoveNone] < 50 || certainSame < 50 {
		t.Errorf("moves %v, %d certain and equal: the changes do not test every answer", count, certainSame)
	}
	// Two targets through continue, and an inner node the rule never stops at: surely the same.
	now := compileRaw(t, `{"routes":[{"receiver":"p","matchers":[],"continue":true},{"receiver":"q","matchers":[],"routes":[{"receiver":"r","matchers":[]}]}]}`, 1)
	next := compileRaw(t, `{"routes":[{"receiver":"p","matchers":[],"continue":true},{"receiver":"p","matchers":[],"routes":[{"receiver":"r","matchers":[]}]}]}`, 2)
	if got := RuleMoves(now, next, RuleIn{Title: "T"}, refTarget); got != MoveNone {
		t.Errorf("an inner node changed: %v, want none", got)
	}
}

// destTree is the benchmark's tree: 50 routes of 9 children, most matchers on labels no rule fixes.
func destTree(ref string) Tree {
	t := Tree{Routes: []Route{}}
	for i := range 50 {
		x := Route{Matchers: []Matcher{{Name: "service", Op: "=", Value: fmt.Sprintf("s%d", i)}}, Receiver: &ref, Routes: []Route{}}
		if i%10 == 0 {
			x.Matchers[0].Name = "team"
		}
		for j := range 9 {
			x.Routes = append(x.Routes, Route{Matchers: []Matcher{{Name: "region", Op: "=~", Value: fmt.Sprintf("eu-%d|us-%d", j, j)}}, Routes: []Route{}})
		}
		t.Routes = append(t.Routes, x)
	}
	return t
}

// BenchmarkDestinations (bench:policy-route, report-only, budget 500 ms): the answer for 2,000
// rules under two trees of 500 routes whose matchers are mostly unknown.
func BenchmarkDestinations(b *testing.B) {
	in := destInput{now: compileTree(b, destTree("p")), next: compileTree(b, destTree("q")),
		live: map[string]store.LiveContactPoint{"p": {UID: "p", Name: "P", Sends: true}, "q": {UID: "q", Name: "Q", Sends: true}}}
	for i := range 2000 {
		in.rules = append(in.rules, RuleIn{UID: fmt.Sprintf("r%d", i), Title: fmt.Sprintf("Rule %d", i), Severity: "SEV2",
			Labels: map[string]string{"team": fmt.Sprintf("s%d", i%60)}})
	}
	b.ReportAllocs()
	for b.Loop() {
		var res DestResult
		if err := in.compute(context.Background(), &res); err != nil || res.MayMove == 0 {
			b.Fatalf("%v, %d may move", err, res.MayMove)
		}
	}
}

// TestDestinationsCancelled: a cancelled question stops.
func TestDestinationsCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	in := destInput{now: compileTree(t, Builtin()), rules: []RuleIn{{Title: "T"}}}
	if err := in.compute(ctx, &DestResult{}); err == nil {
		t.Error("a cancelled question was answered")
	}
}

// TestLabelSuggestions: severity and alertname first, at most 50 names of 50 values, without the
// labels every rule has or none may match.
func TestLabelSuggestions(t *testing.T) {
	var rules []RuleIn
	for i := range 60 {
		rules = append(rules, RuleIn{UID: fmt.Sprint(i), Title: fmt.Sprintf("T%02d", i), Severity: "SEV2",
			Labels: map[string]string{fmt.Sprintf("l%02d", i): "x", "team": "b", "pulsus_state": "firing"}})
	}
	rules[0].Labels["team"] = "a"
	got := labelValues(rules)
	if len(got) != 50 || got[0].Name != "severity" || got[1].Name != "alertname" || len(got[1].Values) != 50 || got[2].Name != "l00" {
		t.Errorf("%d names, the first %v", len(got), got[:min(3, len(got))])
	}
	got = labelValues(rules[:2])
	if want := (LabelValues{"team", []string{"a", "b"}}); !reflect.DeepEqual(got[len(got)-1], want) {
		t.Errorf("team %v, want %v", got[len(got)-1], want)
	}
}
