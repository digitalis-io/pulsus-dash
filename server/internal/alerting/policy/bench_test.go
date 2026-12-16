package policy

import (
	"fmt"
	"testing"
)

// BenchmarkPolicyRoute (bench:policy-route, report-only, budget 50 µs): routing one alert through a
// tree of 500 routes (50 teams of 9 children each, a regex in every child).
func BenchmarkPolicyRoute(b *testing.B) {
	t := Tree{Routes: []Route{}}
	for i := range 50 {
		r := Route{Name: fmt.Sprintf("team-%d", i), Matchers: []Matcher{{Name: "team", Op: "=", Value: fmt.Sprintf("t%d", i)}}, Routes: []Route{}}
		for j := range 9 {
			r.Routes = append(r.Routes, Route{Name: fmt.Sprintf("svc-%d-%d", i, j), Matchers: []Matcher{{Name: "service", Op: "=~",
				Value: fmt.Sprintf("svc%d|api%d", j, j)}}, Routes: []Route{}})
		}
		t.Routes = append(t.Routes, r)
	}
	c, fe := Compile(t, 1)
	if fe != nil {
		b.Fatal(fe)
	}
	labels := map[string]string{"alertname": "A", "team": "t49", "service": "api8", "severity": "crit", "env": "prod"}
	b.ReportAllocs()
	for b.Loop() {
		if len(c.Route(labels).Matches) != 1 {
			b.Fatal("no match")
		}
	}
}

// BenchmarkPolicyInhibit (bench:policy-route's inhibition part, #635, report-only, budget 50 µs):
// one target's inhibition under 100 rules over 20 000 indexed sources (the index is built once per
// deadline and not timed).
func BenchmarkPolicyInhibit(b *testing.B) {
	t := Tree{Routes: []Route{}}
	for i := range 100 {
		t.InhibitRules = append(t.InhibitRules, InhibitRule{Name: fmt.Sprintf("r%d", i),
			SourceMatchers: []Matcher{{Name: "severity", Op: "=", Value: "critical"}, {Name: "team", Op: "=", Value: fmt.Sprintf("t%d", i)}},
			TargetMatchers: []Matcher{{Name: "severity", Op: "=~", Value: "warning|info"}, {Name: "team", Op: "=", Value: fmt.Sprintf("t%d", i)}},
			Equal:          []string{"cluster", "service"}})
	}
	c, fe := Compile(t, 1)
	if fe != nil {
		b.Fatal(fe)
	}
	src := make([]Source, 0, 20000)
	for i := range 20000 {
		var k [24]byte
		k[20], k[21], k[22], k[23] = byte(i>>24), byte(i>>16), byte(i>>8), byte(i) //nolint:gosec // a small index
		src = append(src, Source{Key: k, Labels: map[string]string{"severity": "critical", "team": fmt.Sprintf("t%d", i%100),
			"cluster": fmt.Sprintf("c%d", i%40), "service": fmt.Sprintf("s%d", i%5)}})
	}
	set := c.Sources(src)
	target := map[string]string{"severity": "warning", "team": "t99", "cluster": "c39", "service": "s4"}
	b.ReportAllocs()
	for b.Loop() {
		if c.Inhibits(target, set) == nil {
			b.Fatal("not inhibited")
		}
	}
}
