// Package authz holds the production authoriser of the alert rule routes (#530, T16-036): Local,
// where the local principal holds every permission until sign-in, roles and grants land (D12,
// #391–#393), and ReadFilter, the overlay read's rule filter over any core.Authorizer.
package authz

import (
	"context"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Local is the authoriser of D12: the local principal reads and writes every rule and board of
// its organisation.
type Local struct{}

var _ core.Authorizer = Local{}

// ReadableRules implements core.Authorizer: every rule.
func (Local) ReadableRules(context.Context, *core.RequestCtx) (core.RuleSet, error) {
	return core.AllRules, nil
}

// RuleAllowed implements core.Authorizer: always.
func (Local) RuleAllowed(context.Context, *core.RequestCtx, core.Permission, core.RuleAuthzRef) (bool, error) {
	return true, nil
}

// TeamRulesWritable implements core.Authorizer: always.
func (Local) TeamRulesWritable(context.Context, *core.RequestCtx, string) (bool, error) {
	return true, nil
}

// BoardAllowed implements core.Authorizer: always.
func (Local) BoardAllowed(context.Context, *core.RequestCtx, core.Permission, string) (bool, error) {
	return true, nil
}

// Or is a, or Local when a is nil.
func Or(a core.Authorizer) core.Authorizer {
	if a == nil {
		return Local{}
	}
	return a
}

// ReadFilter is the rule read filter of a (nil: Local): the ids of the rules a allows
// alert.rule.read on, each asked as the caller's read saw it (its owner team from the same
// snapshot as the data, #530), in their order. An authoriser error fails the read.
func ReadFilter(a core.Authorizer) core.RuleReadFilter {
	a = Or(a)
	return func(ctx context.Context, rc *core.RequestCtx, rules []core.RuleAuthzRef) ([]uuid.UUID, error) {
		out := make([]uuid.UUID, 0, len(rules))
		for _, r := range rules {
			ok, err := a.RuleAllowed(ctx, rc, core.PermRuleRead, r)
			if err != nil {
				return nil, err
			}
			if ok {
				out = append(out, r.ID)
			}
		}
		return out, nil
	}
}
