package rules

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// RuleFilterOptions implements core.AlertRules (#529).
func (s *Service) RuleFilterOptions(ctx context.Context, rc *core.RequestCtx, q core.RuleOptionsQuery) ([]core.RuleOption, *core.RuleOptionCursor, error) {
	return nil, nil, nil
}
