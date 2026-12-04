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
