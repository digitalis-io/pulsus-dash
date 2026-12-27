package pdbsource_test

import (
	"errors"
	"slices"
	"strings"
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

// TestRulePlansAsPanel (#888 A3d, T16-010): a rule with the panel's step and data interval plans the
// panel's text in the tick, the preview and the backtest. An expression without an interval of its own
// takes the largest of the queries it names; its own comes first.
func TestRulePlansAsPanel(t *testing.T) {
	u := rangeUpstream(t)
	h := panelGateway(u.URL, nil, counterTypes)
	src, _ := source(counterTypes)
	minute := ptr(int64(60_000))
	rate := func(m string) string { return `sum(rate(` + m + `[$__rate_interval]))` }
	one := spec("promql", rate("x"))
	one.Queries[0].PlanStepMs, one.Queries[0].ScrapeMs = minute, minute
	bare := spec("promql", "http_requests_total")
	bare.Queries[0].PlanStepMs, bare.Queries[0].ScrapeMs = minute, minute
	expr := spec("promql", rate("a"))
	expr.Queries[0].PlanStepMs, expr.Queries[0].ScrapeMs = minute, minute
	expr.Queries = append(expr.Queries, rulespec.Query{Ref: "B", Lang: "promql", Text: rate("b"), PlanStepMs: minute},
		rulespec.Query{Ref: "C", Lang: "expression", Text: "A / B", PlanStepMs: minute, ScrapeMs: minute})
	expr.Condition.Ref = ptr("C")
	// B = A * 100 as the editor's Add expression makes it, without an interval; the condition on B.
	times := spec("promql", rate("a"))
	times.Queries[0].PlanStepMs, times.Queries[0].ScrapeMs = minute, minute
	times.Queries = append(times.Queries, rulespec.Query{Ref: "B", Lang: "expression", Text: "A * 100"})
	times.Condition.Ref = ptr("B")
	larger := expr
	larger.Queries = slices.Clone(expr.Queries)
	larger.Queries[0].ScrapeMs, larger.Queries[1].ScrapeMs, larger.Queries[2].ScrapeMs = ptr(int64(15_000)), minute, nil
	own := expr
	own.Queries = slices.Clone(expr.Queries)
	own.Queries[1].ScrapeMs = ptr(int64(300_000))
	logs := spec("logql", `sum(rate({app="x"}[$__rate_interval]))`)
	logs.Queries[0].PlanStepMs, logs.Queries[0].ScrapeMs = minute, minute
	for _, c := range []struct {
		name  string
		rule  rulespec.Rule
		panel string // the text the panel sends to its route
		want  string
	}{
		{"macro", one, rate("x"), `sum(rate(x[4m]))`},
		{"bare counter", bare, "http_requests_total", `rate(http_requests_total[4m])`},
		{"C = A / B", expr, "(" + rate("a") + "\n) / (" + rate("b") + "\n)", "(sum(rate(a[4m]))\n) / (sum(rate(b[4m]))\n)"},
		{"B = A * 100, the interval on A", times, "(" + rate("a") + "\n) * 100", "(sum(rate(a[4m]))\n) * 100"},
		{"C = A / B, the larger", larger, "(" + rate("a") + "\n) / (" + rate("b") + "\n)", "(sum(rate(a[4m]))\n) / (sum(rate(b[4m]))\n)"},
		{"C = A / B, its own first", own, "(" + rate("a") + "\n) / (" + rate("b") + "\n)", "(sum(rate(a[4m]))\n) / (sum(rate(b[4m]))\n)"},
		{"logql", logs, "", `sum(rate({app="x"}[4m]))`},
	} {
		if c.panel != "" {
			panel := postRoute(t, h, "/api/dash/v1/query/promql/instant?tenant=demo",
				map[string]any{"query": c.panel, "at": tick.UnixMilli(), "step_ms": 60_000, "scrape_ms": 60_000})
			if panel.query != c.want {
				t.Errorf("%s: the panel plans %d %q %v, want %q", c.name, panel.status, panel.query, panel.keys, c.want)
			}
		}
		p, err := src.Plan(ctxWithin(t, 5e9), ruleOf(t, c.rule, u.URL))
		if err != nil || p.Query != c.want || p.StepMs != 60_000 {
			t.Errorf("%s: the tick plans %q @%d, %v; want %q", c.name, p.Query, p.StepMs, err, c.want)
		}
		if got := postPreview(t, h, c.rule); got.query != c.want {
			t.Errorf("%s: the preview plans %d %q %v, want %q", c.name, got.status, got.query, got.keys, c.want)
		}
		bt := postRoute(t, h, "/api/dash/v1/alerting/backtest",
			map[string]any{"draft": draftOf(c.rule), "ownerTeam": "team", "from": tick.UnixMilli() - 3_600_000, "to": tick.UnixMilli()})
		if bt.query != c.want {
			t.Errorf("%s: the backtest plans %d %q %v, want %q", c.name, bt.status, bt.query, bt.keys, c.want)
		}
	}
	// Without the member: the 15 s window, as before it existed.
	one.Queries[0].ScrapeMs = nil
	if p, err := src.Plan(ctxWithin(t, 5e9), ruleOf(t, one, u.URL)); err != nil || p.Query != `sum(rate(x[75s]))` {
		t.Errorf("no data interval: %q, %v; want the window 75s", p.Query, err)
	}
}

// TestDataInterval (#888 A3d, ADR-0092): a query's data interval is its own, else, for an
// expression, the largest of the queries it names, through expressions too (the validator and the
// expansion refuse those today); 0, the default, without the field on any of them.
func TestDataInterval(t *testing.T) {
	q := func(ref, text string, ms int64) rulespec.Query {
		out := rulespec.Query{Ref: ref, Lang: "promql", Text: text}
		if strings.ContainsAny(text, "ABCD") {
			out.Lang = "expression"
		}
		if ms > 0 {
			out.ScrapeMs = &ms
		}
		return out
	}
	for _, c := range []struct {
		name string
		qs   []rulespec.Query // the condition is on the last
		want int64
	}{
		{"none", []rulespec.Query{q("A", "x", 0)}, 0},
		{"none, expression", []rulespec.Query{q("A", "x", 0), q("B", "y", 0), q("C", "A / B", 0)}, 0},
		{"own", []rulespec.Query{q("A", "x", 60_000)}, 60_000},
		{"input", []rulespec.Query{q("A", "x", 60_000), q("B", "A * 100", 0)}, 60_000},
		{"largest", []rulespec.Query{q("A", "x", 60_000), q("B", "y", 300_000), q("C", "A / B", 0)}, 300_000},
		{"own before the inputs", []rulespec.Query{q("A", "x", 60_000), q("B", "A * 100", 30_000)}, 30_000},
		{"not named", []rulespec.Query{q("A", "x", 0), q("B", "y", 60_000), q("C", "A * 100", 0)}, 0},
		{"a data query ignores the others", []rulespec.Query{q("B", "y", 60_000), q("A", "x", 0)}, 0},
		{"nested", []rulespec.Query{q("A", "x", 60_000), q("B", "A * 100", 0), q("C", "B + 1", 0)}, 60_000},
		{"nested, the inner one's own", []rulespec.Query{q("A", "x", 60_000), q("B", "A * 100", 120_000), q("C", "B + A", 0)}, 120_000},
		{"a circle ends", []rulespec.Query{q("A", "x", 60_000), q("B", "C + A", 0), q("C", "B + 1", 0)}, 60_000},
		{"an unknown ref", []rulespec.Query{q("A", "x", 60_000), q("B", "D + A", 0)}, 60_000},
	} {
		if got := pdbsource.DataInterval(c.qs, c.qs[len(c.qs)-1]); got != c.want {
			t.Errorf("%s: %d, want %d", c.name, got, c.want)
		}
	}
}
