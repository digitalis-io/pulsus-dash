package history

import (
	"context"
	"encoding/json"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Event implements core.AlertHistory (#792 §3.4).
func (s *Service) Event(context.Context, *core.RequestCtx, core.EventLookup) (json.RawMessage, error) {
	return nil, core.ErrNotFound
}

// EventRule implements core.AlertHistory (#792 §3.4).
func (s *Service) EventRule(context.Context, *core.RequestCtx, core.EventLookup) (core.RuleVersion, error) {
	return core.RuleVersion{}, core.ErrNotFound
}
