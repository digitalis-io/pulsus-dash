package rules

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// CreateRules is a stub until #527 lands.
func (s *Service) CreateRules(ctx context.Context, rc *core.RequestCtx, specs []json.RawMessage, key core.IdempotencyKey, render core.RuleBatchRender) (core.RuleBatchResult, error) {
	return core.RuleBatchResult{}, errors.New("rules: batch not implemented")
}
