package history

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Events implements core.AlertHistory.
func (s *Service) Events(context.Context, *core.RequestCtx, core.EventQuery) (core.EventPage, error) {
	return core.EventPage{}, nil
}
