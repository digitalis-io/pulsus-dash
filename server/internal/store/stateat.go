package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// stateAtWindowSQL is the state-at window scan (#666): not yet implemented.
const stateAtWindowSQL = `SELECT 1`

// recordReplayHours records the batch's replay hours (#666): not yet implemented.
func (t *OrgTx) recordReplayHours(context.Context, core.EvalBatch, map[uuid.UUID]bool) error {
	return nil
}

// PruneReplayHours deletes the expired replay hours (#666): not yet implemented.
func (t *OrgTx) PruneReplayHours(context.Context) (int64, error) { return 0, nil }
