package rules

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// ExportRules is a stub (#672 tests first).
func (s *Service) ExportRules(ctx context.Context, rc *core.RequestCtx, f core.RuleFilter) (core.RuleExport, error) {
	return core.RuleExport{}, nil
}
