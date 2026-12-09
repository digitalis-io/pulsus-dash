package history

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// SetAck implements core.AlertHistory: the ack write (#640 §4.1).
func (s *Service) SetAck(ctx context.Context, rc *core.RequestCtx, ruleUID, instance string, ack bool) (core.AlertInstance, error) {
	return core.AlertInstance{}, errors.New("history: ack not implemented")
}
