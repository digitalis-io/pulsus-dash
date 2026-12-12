package rules

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var errLinksNotImplemented = errors.New("rules: not implemented")

// PinLink implements core.AlertRules.
func (s *Service) PinLink(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64, p core.RulePin) (core.RuleSaveResult, error) {
	return core.RuleSaveResult{}, errLinksNotImplemented
}

// LinkDrift implements core.AlertRules.
func (s *Service) LinkDrift(ctx context.Context, rc *core.RequestCtx, uid, board, panel string) (core.LinkDrift, error) {
	return core.LinkDrift{}, errLinksNotImplemented
}

// ResyncLink implements core.AlertRules.
func (s *Service) ResyncLink(ctx context.Context, rc *core.RequestCtx, uid, board, panel string, ifMatch int64) (core.RuleSaveResult, error) {
	return core.RuleSaveResult{}, errLinksNotImplemented
}
