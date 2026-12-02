package rules

import (
	"context"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// RuleScope decides whether rc's data scope covers a rule's queries on its binding. Stub.
type RuleScope interface {
	Cover(ctx context.Context, rc *core.RequestCtx, tenant string, qs []rulespec.Query) error
}

// ScopeGate is the production RuleScope. Stub.
type ScopeGate struct{}

// Cover is a stub.
func (ScopeGate) Cover(context.Context, *core.RequestCtx, string, []rulespec.Query) error { return nil }
