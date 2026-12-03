package pdbsource_test

import (
	"errors"
	"slices"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

var counterTypes = promplan.StaticTypes{"http_requests_total": promplan.MetricCounter}

// unit:plan-parity TestRulePlanParity (T16-010): a rule with planStepMs 15000 plans the text a
// panel route plans at step_ms 15000, byte for byte; without planStepMs it plans at its interval.
func TestRulePlanParity(t *testing.T) {
	u := planUpstream(t)
	h := panelGateway(u.URL, nil, counterTypes)
	src, _ := source(counterTypes)
	cases := []struct {
		lang, text string
		filters    []rulespec.Filter
		differ     bool // the plan at the 60 s interval differs from the 15 s one
	}{
		{"promql", `http_requests_total{job="api"}`, nil, true},
		{"promql", `sum(rate(x[$__rate_interval]))`, nil, true},
		{"promql", `sum(rate(x[5m]))`, []rulespec.Filter{{Label: "env", Value: "prod"}}, false},
		{"logql", `count_over_time({app="checkout"} |= "error" [$__interval])`, nil, true},
	}
	for _, c := range cases {
		var route routeResult
		if c.lang == "promql" {
			var fs []map[string]string
			for _, f := range c.filters {
				fs = append(fs, map[string]string{"name": f.Label, "value": f.Value})
			}
			route = promInstant(t, h, c.text, nil, fs)
		} else {
			route = logRange(t, h, c.text, nil)
		}
		if route.query == "" {
			t.Fatalf("%s: the route answered %d without a plan (%v)", c.text, route.status, route.keys)
		}
		s := spec(c.lang, c.text)
		s.Filters = c.filters
		s.Queries[0].PlanStepMs = ptr(int64(15_000))
		p, err := src.Plan(ctxWithin(t, 5e9), ruleOf(t, s, u.URL))
		if err != nil || p.Query != route.query || p.StepMs != 15_000 || p.Ref != "A" || p.Lang != c.lang {
			t.Errorf("%s: Plan = %+v, %v; want the route's %q at 15000", c.text, p, err, route.query)
		}
		s.Queries[0].PlanStepMs = nil
		p60, err := src.Plan(ctxWithin(t, 5e9), ruleOf(t, s, u.URL))
		if err != nil || p60.StepMs != 60_000 || (p60.Query != route.query) != c.differ {
			t.Errorf("%s at the interval: %+v, %v; differs %v", c.text, p60, err, c.differ)
		}
	}
}

// TestPlanInputs (T07 §4.14, §4.1): rate, the expression expansion, refusals; no request for any
// refusal.
func TestPlanInputs(t *testing.T) {
	u := planUpstream(t)
	src, _ := source(counterTypes)
	plan := func(s rulespec.Rule) (pdbsource.Planned, error) {
		return src.Plan(ctxWithin(t, 5e9), ruleOf(t, s, u.URL))
	}
	for _, c := range []struct {
		rate *string
		want string
	}{
		{nil, `rate(http_requests_total[75s])`},
		{ptr("auto"), `rate(http_requests_total[75s])`},
		{ptr("off"), `http_requests_total`},
	} {
		s := spec("promql", "http_requests_total")
		s.Queries[0].Rate = c.rate
		if p, err := plan(s); err != nil || p.Query != c.want {
			t.Errorf("rate %v: %q, %v; want %q", c.rate, p.Query, err, c.want)
		}
	}
	refused := func(what string, s rulespec.Rule, key string) {
		t.Helper()
		r := ruleOf(t, s, u.URL)
		_, err := src.Plan(ctxWithin(t, 5e9), r)
		var pe *pdbsource.PlanError
		if !errors.As(err, &pe) || pe.Key != key {
			t.Errorf("%s: Plan error %v, want PlanError %s", what, err, key)
		}
		u.reset()
		_, err = src.Eval(ctxWithin(t, 5e9), r, tick)
		if !errors.As(err, &pe) || pe.Key != key {
			t.Errorf("%s: Eval error %v, want PlanError %s", what, err, key)
		}
		if n := len(u.requests()); n != 0 {
			t.Errorf("%s: %d requests sent for a refusal", what, n)
		}
	}
	s := spec("promql", "http_requests_total")
	s.Queries[0].Rate = ptr("on")
	refused("rate on", s, "rule.rate.invalid")

	expr := spec("promql", "sum(rate(errors[5m]))")
	expr.Queries = append(expr.Queries, rulespec.Query{Ref: "B", Lang: "promql", Text: "sum(rate(requests[5m]))"},
		rulespec.Query{Ref: "C", Lang: "expression", Text: "A / B"})
	expr.Condition.Ref = ptr("C")
	if p, err := plan(expr); err != nil || p.Query != "(sum(rate(errors[5m]))\n) / (sum(rate(requests[5m]))\n)" || p.Ref != "C" || p.Lang != "promql" {
		t.Errorf("C = A / B: %+v, %v", p, err)
	}
	expr.Condition.Ref = ptr("A")
	if p, err := plan(expr); err != nil || p.Query != "sum(rate(errors[5m]))" || p.Ref != "A" {
		t.Errorf("A: %+v, %v", p, err)
	}

	bound := spec("promql", `sum(up{service="$service"})`)
	bound.Vars = map[string][]string{"service": {"a", "b"}}
	refused("bound multi-value in =", bound, "variable.unrepresentable")
	refused("$__range", spec("promql", "sum(rate(x[$__range]))"), "query.no_window")
	refused("reserved", spec("promql", "ALERTS"), "query.reserved")
	other := ruleOf(t, spec("promql", "sum(up)"), u.URL)
	other.Tenant.OrgID = otherOrg
	var pe *pdbsource.PlanError
	if _, err := src.Eval(ctxWithin(t, 5e9), other, tick); !errors.As(err, &pe) || pe.Key != "rule.binding.org" {
		t.Errorf("binding of another org: %v, want PlanError rule.binding.org", err)
	}
	if n := len(u.requests()); n != 0 {
		t.Errorf("%d requests sent for refusals", n)
	}
}

// unit:plan-parity TestRuleVarsParity (T16-034, ALR-098): bound values, fan-out and the All
// markers plan the text a panel plans with the same selection in `=~"$service"`.
func TestRuleVarsParity(t *testing.T) {
	u := planUpstream(t)
	h := panelGateway(u.URL, nil, promplan.StaticTypes{})
	src, _ := source(promplan.StaticTypes{})
	texts := map[string]struct{ eq, re string }{
		"promql": {`sum(up{app="x", service="$service"})`, `sum(up{app="x", service=~"$service"})`},
		"logql":  {`sum(count_over_time({app="x", service="$service"}[1m]))`, `sum(count_over_time({app="x", service=~"$service"}[1m]))`},
	}
	all := "prod-.+"
	type sel struct {
		vars   []string
		varAll *string
		fan    []string
		fanAll *string
		eq     bool // the rule's text uses `=`, else `=~`
	}
	cases := []struct {
		name  string
		rule  sel
		panel map[string]any // the panel's vars.service, in `=~` unless panelEq
		eq    bool
	}{
		{"fan-out [a,b,c] in =", sel{vars: []string{"x"}, fan: []string{"a", "b", "c"}, eq: true}, map[string]any{"values": []string{"a", "b", "c"}}, false},
		{"bound [a,b] in =~", sel{vars: []string{"a", "b"}}, map[string]any{"values": []string{"a", "b"}}, false},
		{"bound All in =~", sel{vars: []string{}, varAll: &all}, map[string]any{"all": all}, false},
		{"fan-out All in =", sel{vars: []string{"x"}, fan: []string{}, fanAll: &all, eq: true}, map[string]any{"all": all}, false},
		{"fan-out All in =~", sel{vars: []string{"x"}, fan: []string{}, fanAll: &all}, map[string]any{"all": all}, false},
		{"literal $__all bound", sel{vars: []string{"$__all"}, eq: true}, map[string]any{"values": []string{"$__all"}}, true},
		{"literal $__all fan-out", sel{vars: []string{"x"}, fan: []string{"$__all"}, eq: true}, map[string]any{"values": []string{"$__all"}}, true},
		{"mixed $__all bound", sel{vars: []string{"$__all", "a"}}, map[string]any{"values": []string{"$__all", "a"}}, false},
	}
	for _, lang := range []string{"promql", "logql"} {
		tx := texts[lang]
		for _, c := range cases {
			panelText := tx.re
			if c.eq {
				panelText = tx.eq
			}
			vars := map[string]any{"service": c.panel}
			var route routeResult
			if lang == "promql" {
				route = promInstant(t, h, panelText, vars, nil)
			} else {
				route = logRange(t, h, panelText, vars)
			}
			if route.query == "" {
				t.Fatalf("%s %s: the route answered %d without a plan (%v)", lang, c.name, route.status, route.keys)
			}
			text := tx.re
			if c.rule.eq {
				text = tx.eq
			}
			s := spec(lang, text)
			s.Queries[0].PlanStepMs = ptr(int64(15_000))
			s.Vars = map[string][]string{"service": c.rule.vars}
			if c.rule.varAll != nil {
				s.VarAll = map[string]string{"service": *c.rule.varAll}
			}
			if c.rule.fan != nil {
				s.FanOut = &rulespec.FanOut{Variable: "service", Label: "service", Values: c.rule.fan, AllValue: c.rule.fanAll}
			}
			p, err := src.Plan(ctxWithin(t, 5e9), ruleOf(t, s, u.URL))
			if err != nil || p.Query != route.query {
				t.Errorf("%s %s: rule plans %q, %v; the panel %q", lang, c.name, p.Query, err, route.query)
			}
		}
		// Bound All in `=`: the panel route's refusal, and no request.
		route := promInstant(t, h, tx.eq, map[string]any{"service": map[string]any{"all": all}}, nil)
		if lang == "logql" {
			route = logRange(t, h, tx.eq, map[string]any{"service": map[string]any{"all": all}})
		}
		s := spec(lang, tx.eq)
		s.Vars = map[string][]string{"service": {}}
		s.VarAll = map[string]string{"service": all}
		u.reset()
		_, err := src.Eval(ctxWithin(t, 5e9), ruleOf(t, s, u.URL), tick)
		var pe *pdbsource.PlanError
		if !errors.As(err, &pe) || !slices.Contains(route.keys, pe.Key) || pe.Key != "variable.unrepresentable" {
			t.Errorf("%s bound All in =: %v; the panel %v", lang, err, route.keys)
		}
		if n := len(u.requests()); n != 0 {
			t.Errorf("%s bound All in =: %d requests", lang, n)
		}
	}
}
