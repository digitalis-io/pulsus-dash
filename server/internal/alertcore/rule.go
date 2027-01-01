package alertcore

import (
	"errors"
	"fmt"
	"slices"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
)

// ErrUnsupported is a rule kind or condition the core does not evaluate yet.
var ErrUnsupported = errors.New("alertcore: unsupported rule kind or condition")

// ErrInvalidRule is a rule that is not valid for evaluation.
var ErrInvalidRule = errors.New("alertcore: rule not valid for evaluation")

// condOps are the operators of each condition type (noData takes none).
var condOps = map[CondType][]string{
	CondThreshold: {OpAbove, OpBelow},
	CondRange:     {OpInside, OpOutside},
	CondChange:    {OpIncrease, OpDecrease},
}

// FromSpec reads a spec that rulespec.Parse accepted. Links, queries, labels, annotations,
// notify, vars, filters and fanOut are not read (ADR-0069 §6, T16-030). An absent noData is ignore, an
// absent error policy alert, an absent keepFiringFor 0 and an absent damping false. A kind or
// condition the core does not evaluate is ErrUnsupported; any other unusable rule is
// ErrInvalidRule.
func FromSpec(r *rulespec.Rule) (CoreRule, error) {
	if r == nil {
		return CoreRule{}, fmt.Errorf("%w: nil rule", ErrInvalidRule)
	}
	var out CoreRule
	switch Kind(r.Kind) {
	case KindThreshold, KindAbsence, KindSloBurn:
		out.Kind = Kind(r.Kind)
	default:
		return CoreRule{}, fmt.Errorf("%w: kind %q", ErrUnsupported, r.Kind)
	}
	var err error
	if out.IntervalMs, err = durationMs("interval", &r.Interval); err != nil {
		return CoreRule{}, err
	}
	cond, err := condition(out.Kind, r.Condition, out.IntervalMs)
	if err != nil {
		return CoreRule{}, err
	}
	out.Cond = cond
	if out.ForMs, err = durationMs("for", &r.For); err != nil {
		return CoreRule{}, err
	}
	if r.KeepFiringFor != nil {
		if out.KeepFiringMs, err = durationMs("keepFiringFor", r.KeepFiringFor); err != nil {
			return CoreRule{}, err
		}
	}
	out.Severity = Severity(r.Severity)
	if !slices.Contains([]Severity{SEV1, SEV2, SEV3, SEV4}, out.Severity) {
		return CoreRule{}, fmt.Errorf("%w: severity %q", ErrInvalidRule, r.Severity)
	}
	switch {
	case r.NoData == nil || *r.NoData == rulespec.NoDataIgnore:
	case *r.NoData == rulespec.NoDataAlert:
		out.NoDataAlert = true
	default:
		return CoreRule{}, fmt.Errorf("%w: noData %q", ErrInvalidRule, *r.NoData)
	}
	if out.Error, err = policy(r.Error); err != nil {
		return CoreRule{}, err
	}
	out.Damping = r.Damping != nil && *r.Damping
	return out, nil
}

// condition maps the condition of a rule of a supported kind; intervalMs is the rule's tick.
func condition(kind Kind, c rulespec.Condition, intervalMs int64) (Condition, error) {
	t := CondType(c.Type)
	switch {
	case c.Type == "anomaly":
		return Condition{}, fmt.Errorf("%w: condition %q", ErrUnsupported, c.Type)
	case kind == KindThreshold && (t == CondThreshold || t == CondRange || t == CondChange):
	case kind == KindAbsence && t == CondNoData:
	case kind == KindSloBurn && t == CondSloBurn:
		return burnCondition(c, intervalMs)
	default:
		return Condition{}, fmt.Errorf("%w: condition %q for kind %q", ErrInvalidRule, c.Type, kind)
	}
	out := Condition{Type: t}
	if t != CondNoData {
		if c.Op == nil || !slices.Contains(condOps[t], *c.Op) {
			return Condition{}, fmt.Errorf("%w: condition %q op", ErrInvalidRule, c.Type)
		}
		out.Op = *c.Op
	}
	missing := func(f string) error {
		return fmt.Errorf("%w: condition %q needs %s", ErrInvalidRule, c.Type, f)
	}
	var err error
	switch t {
	case CondThreshold:
		if c.Value == nil {
			return Condition{}, missing("value")
		}
		out.Value = *c.Value
	case CondRange:
		if c.Low == nil || c.High == nil {
			return Condition{}, missing("low and high")
		}
		out.Low, out.High = *c.Low, *c.High
	case CondChange:
		if c.By == nil || c.ByMode == nil || c.Over == nil {
			return Condition{}, missing("by, byMode and over")
		}
		out.By, out.Percent = *c.By, *c.ByMode == "percent"
		if out.OverMs, err = durationMs("condition.over", c.Over); err != nil {
			return Condition{}, err
		}
	case CondNoData:
		if c.Over == nil {
			return Condition{}, missing("over")
		}
		if out.OverMs, err = durationMs("condition.over", c.Over); err != nil {
			return Condition{}, err
		}
	}
	return out, nil
}

// burnCondition is an SLO burn condition in integers (T16-041): the budget in 10⁻⁸ units and each
// pair's windows in ticks with its factor in thousandths. A pair off the tick grid, a factor out
// of range or one a ratio of 1 cannot pass is an invalid rule.
func burnCondition(c rulespec.Condition, intervalMs int64) (Condition, error) {
	if c.Objective == nil || len(c.Windows) == 0 || len(c.Windows) > 4 {
		return Condition{}, fmt.Errorf("%w: condition sloBurn needs an objective and 1 to 4 windows", ErrInvalidRule)
	}
	obj := *c.Objective
	if !(obj > 0 && obj <= 99.9999) || intervalMs <= 0 {
		return Condition{}, fmt.Errorf("%w: condition sloBurn objective", ErrInvalidRule)
	}
	out := Condition{Type: CondSloBurn, BudgetQ: rulespec.BurnBudgetQ(obj), Windows: make([]BurnWindow, 0, len(c.Windows))}
	ticks := func(d string) (int64, bool) {
		ms := rulespec.DurationSeconds(d) * 1000
		return ms / intervalMs, ms > 0 && ms%intervalMs == 0 && ms/intervalMs <= 10_000
	}
	for _, w := range c.Windows {
		long, okL := ticks(w.Long)
		short, okS := ticks(w.Short)
		fq := rulespec.BurnFactorQ(w.Factor)
		if !okL || !okS || short >= long || !(w.Factor >= 0.001 && w.Factor <= 1000) || fq*out.BudgetQ >= 100_000_000_000 {
			return Condition{}, fmt.Errorf("%w: condition sloBurn window %s/%s", ErrInvalidRule, w.Long, w.Short)
		}
		out.Windows = append(out.Windows, BurnWindow{LongTicks: long, ShortTicks: short, FactorQ: fq})
	}
	return out, nil
}

// durationMs converts a spec duration to ms; an absent or empty one is an invalid rule.
func durationMs(field string, d *string) (int64, error) {
	if d == nil || *d == "" {
		return 0, fmt.Errorf("%w: %s missing", ErrInvalidRule, field)
	}
	return rulespec.DurationSeconds(*d) * 1000, nil
}

// policy maps an optional Error policy; absent is alert.
func policy(p *string) (Policy, error) {
	if p == nil {
		return PolicyAlert, nil
	}
	switch v := Policy(*p); v {
	case PolicyAlert, PolicyIgnore, PolicyKeepLast, PolicyOK:
		return v, nil
	}
	return "", fmt.Errorf("%w: error policy %q", ErrInvalidRule, *p)
}
