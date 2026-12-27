package pdbsource

import (
	"context"
	"errors"
	"slices"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	logplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/logs"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

// The data languages of a rule.
const (
	langPromQL = "promql"
	langLogQL  = "logql"
)

// condRef is the rule's condition ref ("" when it has none).
func condRef(r *eval.Rule) string {
	if r.Spec.Condition.Ref == nil {
		return ""
	}
	return *r.Spec.Condition.Ref
}

// refused is a PlanError of ref.
func refused(ref, key, msg string) *PlanError { return &PlanError{Ref: ref, Key: key, Message: msg} }

// plan is §4.1: the condition ref's text (an expression expanded over the data queries), its
// language, step, data interval, rate, variables and filters, through the panels' planner with the reserved
// class and byte guard checks before and after; metric types are read only when the plan depends
// on them, and their failure is an error, never a degraded plan.
func (s *Source) plan(ctx context.Context, r *eval.Rule, rc *core.RequestCtx) (Planned, error) {
	ref := condRef(r)
	i := slices.IndexFunc(r.Spec.Queries, func(q rulespec.Query) bool { return q.Ref == ref })
	if i < 0 {
		return Planned{}, refused(ref, "condition.ref.unknown", "the condition names no query of the rule")
	}
	q := r.Spec.Queries[i]
	lang := ""
	for _, d := range r.Spec.Queries {
		if d.Lang == langPromQL || d.Lang == langLogQL {
			lang = d.Lang
			break
		}
	}
	text := q.Text
	if q.Lang == "expression" {
		qs := make([]alertlinks.Query, 0, len(r.Spec.Queries))
		for _, d := range r.Spec.Queries {
			qs = append(qs, alertlinks.Query{Ref: d.Ref, Lang: d.Lang, Text: d.Text})
		}
		var err error
		if text, err = alertlinks.Expand(q.Text, qs); err != nil {
			return Planned{}, expansionError(ref, err)
		}
	}
	step := r.Interval.Milliseconds()
	if q.PlanStepMs != nil {
		step = *q.PlanStepMs
	}
	scrape := dataInterval(r.Spec.Queries, q)
	vs, regex := ruleVars(r.Spec)
	filters := make([]labelfilter.Filter, 0, len(r.Spec.Filters))
	for _, f := range r.Spec.Filters {
		filters = append(filters, labelfilter.Filter{Name: f.Label, Value: f.Value})
	}
	switch lang {
	case langPromQL:
		rate := true
		if q.Rate != nil {
			switch *q.Rate {
			case "auto":
			case "off":
				rate = false
			default:
				return Planned{}, refused(ref, "rule.rate.invalid", "rate must be auto or off")
			}
		}
		return s.planProm(ctx, rc, ref, promplan.Inputs{Query: text, Vars: vs, Kind: promplan.KindInstant, Rate: rate,
			StepMs: step, ScrapeMs: scrape, Filters: filters, Rank: promplan.RankNone, RegexVars: regex})
	case langLogQL:
		return planLogs(ref, logplan.Inputs{Query: text, Vars: vs, Kind: logplan.KindInstant, StepMs: step, ScrapeMs: scrape,
			Filters: filters, RegexVars: regex})
	}
	return Planned{}, refused(ref, "queries.data.none", "the rule has no PromQL or LogQL query")
}

// dataInterval is q's data interval in ms (#888, ADR-0092): its own scrapeMs, else, for an
// expression, the largest of the queries of qs it names, through expressions too; 0, the default,
// when none has one. Whatever wrote the rule (the editor, the API, a document), its tick, preview
// and backtest get the same.
func dataInterval(qs []rulespec.Query, q rulespec.Query) int64 {
	seen := map[string]bool{}
	var of func(q rulespec.Query) int64
	of = func(q rulespec.Query) int64 {
		switch {
		case q.ScrapeMs != nil:
			return *q.ScrapeMs
		case q.Lang != "expression" || seen[q.Ref]:
			return 0
		}
		seen[q.Ref] = true // a circle ends here; the expansion refuses it
		var ms int64
		for _, ref := range alertlinks.ReferencedRefs(q.Text) {
			if i := slices.IndexFunc(qs, func(d rulespec.Query) bool { return d.Ref == ref }); i >= 0 {
				ms = max(ms, of(qs[i]))
			}
		}
		return ms
	}
	return of(q)
}

// expansionError is the refusal of an expression the expansion cannot write.
func expansionError(ref string, err error) *PlanError {
	var missing *alertlinks.MissingRefError
	switch {
	case errors.Is(err, alertlinks.ErrExpressionNone):
		return refused(ref, "queries.expression.none", "the expression names no query")
	case errors.Is(err, alertlinks.ErrExpressionChained):
		return refused(ref, "queries.expression.chained", "the expression names an expression")
	case errors.As(err, &missing):
		return refused(ref, "queries.expression.ref.unknown", "the expression names a ref the rule lacks")
	}
	return refused(ref, "queries.expression.invalid", "the expression cannot be expanded")
}

// ruleVars are the rule's variables as a panel sends them (§3.2b): a marker present is All with its
// regex; else the list, every value literal ($__all too). The fan-out replaces its variable's
// values and is the one regex variable (T16-034).
func ruleVars(s rulespec.Rule) (map[string]vars.Value, []string) {
	out := make(map[string]vars.Value, len(s.Vars)+1)
	for name, list := range s.Vars {
		if re, ok := s.VarAll[name]; ok {
			out[name] = vars.Value{All: &re}
			continue
		}
		out[name] = vars.Value{Values: append([]string{}, list...)}
	}
	f := s.FanOut
	if f == nil {
		return out, nil
	}
	if f.AllValue != nil {
		re := *f.AllValue
		out[f.Variable] = vars.Value{All: &re}
	} else {
		out[f.Variable] = vars.Value{Values: append([]string{}, f.Values...)}
	}
	return out, []string{f.Variable}
}

// planRefusal is a planner's refusal as a PlanError: its first message key.
func planRefusal(ref, key, msg string) *PlanError {
	if key == "" {
		key = "query.invalid"
	}
	return refused(ref, key, msg)
}

func firstKey[F any](fields []F, key func(F) string) string {
	if len(fields) == 0 {
		return ""
	}
	return key(fields[0])
}

// reserved is the refusal of a reserved selector (T07 §0 v1: nothing resolves to a virtual source).
func reserved(ref string) *PlanError {
	return refused(ref, "query.reserved", "the query reads a reserved selector")
}

// planProm is the PromQL row of §4.1.
func (s *Source) planProm(ctx context.Context, rc *core.RequestCtx, ref string, in promplan.Inputs) (Planned, error) {
	promErr := func(pe *promplan.PlanError) error {
		return planRefusal(ref, firstKey(pe.Fields, func(f promplan.FieldError) string { return f.MessageKey }), pe.Message)
	}
	prepared, pe := promplan.Prepare(in)
	if pe != nil {
		return Planned{}, promErr(pe)
	}
	class := prepared.Class()
	if class.Source != promplan.SourcePulsusDB || pulsusdb.CheckReserved("query", prepared.Substituted()) != nil {
		return Planned{}, reserved(ref)
	}
	step := promplan.FloorStep(in.StepMs, class.FloorMs)
	if pe := prepared.CheckCap(step); pe != nil {
		return Planned{}, promErr(pe)
	}
	types := promplan.MetricTypes{}
	if prepared.NeedsTypes() {
		t, err := s.o.Types.Types(ctx, rc)
		if err != nil {
			return Planned{}, typesError(ctx, err)
		}
		types = t
	}
	planned, pe := prepared.Plan(step, types)
	if pe != nil {
		return Planned{}, promErr(pe)
	}
	if pulsusdb.CheckReserved("query", planned.Query) != nil {
		return Planned{}, reserved(ref)
	}
	return Planned{Ref: ref, Lang: langPromQL, Query: planned.Query, StepMs: planned.StepMs, Expanded: planned.Expanded,
		RateApplied: planned.RateApplied, Bytes: planned.Bytes}, nil
}

// planLogs is the LogQL row of §4.1: the step has no floor (T07 §4.3).
func planLogs(ref string, in logplan.Inputs) (Planned, error) {
	logErr := func(pe *logplan.PlanError) error {
		return planRefusal(ref, firstKey(pe.Fields, func(f logplan.FieldError) string { return f.MessageKey }), pe.Message)
	}
	prepared, pe := logplan.Prepare(in)
	if pe != nil {
		return Planned{}, logErr(pe)
	}
	if prepared.Class().Source != logplan.SourcePulsusDB || pulsusdb.CheckReserved("query", prepared.Substituted()) != nil {
		return Planned{}, reserved(ref)
	}
	if pe := prepared.CheckCap(in.StepMs); pe != nil {
		return Planned{}, logErr(pe)
	}
	planned, pe := prepared.Plan(in.StepMs)
	if pe != nil {
		return Planned{}, logErr(pe)
	}
	if planned.Class.Source != logplan.SourcePulsusDB || pulsusdb.CheckReserved("query", planned.Query) != nil {
		return Planned{}, reserved(ref)
	}
	return Planned{Ref: ref, Lang: langLogQL, Query: planned.Query, StepMs: planned.StepMs, Expanded: planned.Expanded,
		Bytes: planned.Bytes}, nil
}
