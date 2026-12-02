package alertcore

import (
	"errors"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
)

// ErrUnsupported is a rule kind or condition the core does not evaluate yet.
var ErrUnsupported = errors.New("alertcore: unsupported rule kind or condition")

// ErrInvalidRule is a rule that is not valid for evaluation.
var ErrInvalidRule = errors.New("alertcore: rule not valid for evaluation")

// FromSpec reads a spec that rulespec.Parse accepted.
func FromSpec(r *rulespec.Rule) (CoreRule, error) {
	_ = r
	return CoreRule{}, nil
}
