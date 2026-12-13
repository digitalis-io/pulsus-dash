package rules

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var errImportStub = errors.New("rules: import not implemented")

// ImportRules implements core.AlertRules (stub).
func (s *Service) ImportRules(ctx context.Context, rc *core.RequestCtx, body []byte, req core.RuleImportRequest) (core.RuleImportReport, error) {
	return core.RuleImportReport{}, errImportStub
}
