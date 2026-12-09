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

// ReadFilter is the rule read filter of a (nil: Local): the ids of ruleIDs in a.ReadableRules, in
// their order; every id for All, none for the zero set. An authoriser error fails the read.
func ReadFilter(a core.Authorizer) core.RuleReadFilter {
	a = Or(a)
	return func(ctx context.Context, rc *core.RequestCtx, ruleIDs []uuid.UUID) ([]uuid.UUID, error) {
		set, err := a.ReadableRules(ctx, rc)
		if err != nil {
			return nil, err
		}
		if set.All {
			return ruleIDs, nil
		}
		readable := make(map[uuid.UUID]struct{}, len(set.IDs))
		for _, id := range set.IDs {
			readable[id] = struct{}{}
		}
		out := make([]uuid.UUID, 0, len(ruleIDs))
		for _, id := range ruleIDs {
			if _, ok := readable[id]; ok {
				out = append(out, id)
			}
		}
		return out, nil
	}
}
