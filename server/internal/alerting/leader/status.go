package leader

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Status is GET /api/dash/v1/alerting/status (T16-039).
func (c *Candidate) Status(ctx context.Context, org core.OrgID) (core.AlertingStatus, error) {
	return core.AlertingStatus{}, nil
}
