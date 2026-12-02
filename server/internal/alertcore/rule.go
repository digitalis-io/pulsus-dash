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
// notify, vars, filters and fanOut are not read (ADR-0069 §6, T16-030). An absent noData or
// error policy is alert, an absent keepFiringFor 0 and an absent damping false. A kind or
// condition the core does not evaluate is ErrUnsupported; any other unusable rule is
// ErrInvalidRule.
func FromSpec(r *rulespec.Rule) (CoreRule, error) {
	if r == nil {
		return CoreRule{}, fmt.Errorf("%w: nil rule", ErrInvalidRule)
	}
	var out CoreRule
	switch Kind(r.Kind) {
	case KindThreshold, KindAbsence:
		out.Kind = Kind(r.Kind)
	default:
		return CoreRule{}, fmt.Errorf("%w: kind %q", ErrUnsupported, r.Kind)
	}
	cond, err := condition(out.Kind, r.Condition)
	if err != nil {
		return CoreRule{}, err
	}
	out.Cond = cond
	if out.IntervalMs, err = durationMs("interval", &r.Interval); err != nil {
		return CoreRule{}, err
	}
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
	if out.NoData, err = policy("noData", r.NoData); err != nil {
		return CoreRule{}, err
	}
	if out.Error, err = policy("error", r.Error); err != nil {
		return CoreRule{}, err
	}
	out.Damping = r.Damping != nil && *r.Damping
	return out, nil
}

// condition maps the condition of a rule of a supported kind.
func condition(kind Kind, c rulespec.Condition) (Condition, error) {
	t := CondType(c.Type)
	switch {
	case c.Type == "anomaly" || c.Type == "sloBurn":
		return Condition{}, fmt.Errorf("%w: condition %q", ErrUnsupported, c.Type)
	case kind == KindThreshold && (t == CondThreshold || t == CondRange || t == CondChange):
	case kind == KindAbsence && t == CondNoData:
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

// durationMs converts a spec duration to ms; an absent or empty one is an invalid rule.
func durationMs(field string, d *string) (int64, error) {
	if d == nil || *d == "" {
		return 0, fmt.Errorf("%w: %s missing", ErrInvalidRule, field)
	}
	return rulespec.DurationSeconds(*d) * 1000, nil
}

// policy maps an optional NoData or Error policy; absent is alert.
func policy(field string, p *string) (Policy, error) {
	if p == nil {
		return PolicyAlert, nil
	}
	switch v := Policy(*p); v {
	case PolicyAlert, PolicyIgnore, PolicyKeepLast, PolicyOK:
		return v, nil
	}
	return "", fmt.Errorf("%w: %s policy %q", ErrInvalidRule, field, *p)
}
