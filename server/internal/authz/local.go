// Package authz holds the production authoriser of the alert rule routes (#530, T16-036): Local,
// where the local principal holds every permission until sign-in, roles and grants land (D12,
// #391–#393), and ReadFilter, the overlay read's rule filter over any core.Authorizer.
package authz

import (
	"context"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Local is the authoriser of D12.
type Local struct{}

var _ core.Authorizer = Local{}

// ReadableRules implements core.Authorizer.
func (Local) ReadableRules(context.Context, *core.RequestCtx) (core.RuleSet, error) {
	return core.RuleSet{}, nil
}

// RuleAllowed implements core.Authorizer.
func (Local) RuleAllowed(context.Context, *core.RequestCtx, core.Permission, core.RuleAuthzRef) (bool, error) {
	return false, nil
}

// TeamRulesWritable implements core.Authorizer.
func (Local) TeamRulesWritable(context.Context, *core.RequestCtx, string) (bool, error) {
	return false, nil
}

// BoardAllowed implements core.Authorizer.
func (Local) BoardAllowed(context.Context, *core.RequestCtx, core.Permission, string) (bool, error) {
	return false, nil
}

// ReadFilter is a's rule read filter.
func ReadFilter(a core.Authorizer) core.RuleReadFilter {
	return func(context.Context, *core.RequestCtx, []uuid.UUID) ([]uuid.UUID, error) { return nil, nil }
}
