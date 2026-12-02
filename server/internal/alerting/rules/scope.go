package rules

import (
	"context"
	"fmt"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/entity"
)

// RuleScope decides whether rc's data scope covers a rule's queries on its binding (T16-036, the
// data-scope part), before any write. tenant "" is the organisation's default binding.
type RuleScope interface {
	Cover(ctx context.Context, rc *core.RequestCtx, tenant string, qs []rulespec.Query) error
}

// ScopeGate is the production RuleScope. An unset scope is core.ErrScopeDenied; the full tenant
// (the local principal's, D12) covers every query; a restricted scope is denied too, compiled or
// not: there is no PromQL or LogQL compiler under scope clauses until T10, and the data routes
// deny restricted scopes the same way (fail closed, T12-018).
type ScopeGate struct{}

var _ RuleScope = ScopeGate{}

// Cover implements RuleScope.
func (ScopeGate) Cover(_ context.Context, rc *core.RequestCtx, _ string, _ []rulespec.Query) error {
	full, clauses, err := rc.Scope.AnnotationScope()
	if err != nil {
		return err
	}
	if full {
		return nil
	}
	if _, err := entity.CompileScope(clauses); err != nil {
		return fmt.Errorf("rules: %w: %w", core.ErrScopeDenied, err)
	}
	return fmt.Errorf("rules: restricted scope cannot cover rule queries: %w", core.ErrScopeDenied)
}
