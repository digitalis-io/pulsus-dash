package rules

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// unit:rule-scope-gate (T16-036): unset, uncompilable and restricted scopes are denied before any
// write; only the full tenant passes (no PromQL or LogQL compiler under clauses until T10).
func TestScopeGate(t *testing.T) {
	qs := []rulespec.Query{{Ref: "A", Lang: "promql", Text: "up"}}
	cases := []struct {
		name  string
		scope core.DataScope
		deny  bool
	}{
		{"unset", core.DataScope{}, true},
		{"uncompilable", core.ScopedTenant(core.ScopeClause{Bindings: []uuid.UUID{}}), true},
		{"restricted", core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"service": {"a"}}}), true},
		{"full", core.FullTenantScope(), false},
	}
	for _, c := range cases {
		rc := &core.RequestCtx{Org: core.OrgID{1}, Actor: core.LocalActor(), Scope: c.scope}
		for _, tenant := range []string{"", "prod"} {
			err := ScopeGate{}.Cover(context.Background(), rc, tenant, qs)
			if c.deny && !errors.Is(err, core.ErrScopeDenied) {
				t.Errorf("%s (tenant %q): %v, want ErrScopeDenied", c.name, tenant, err)
			}
			if !c.deny && err != nil {
				t.Errorf("%s (tenant %q): %v, want nil", c.name, tenant, err)
			}
		}
	}
}
