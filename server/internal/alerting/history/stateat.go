package history

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// StateAt implements core.AlertHistory (#666): not yet implemented.
func (s *Service) StateAt(ctx context.Context, rc *core.RequestCtx, q core.StateAtQuery) (core.StateAtResult, error) {
	return core.StateAtResult{}, errors.New("history: state-at not implemented")
}
