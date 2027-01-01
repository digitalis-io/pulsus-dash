package auditlog

import (
	"context"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

type checkLimits struct {
	entries, chunk int
	time           time.Duration
}

var checkPart = checkLimits{entries: 20_000, chunk: 500, time: 2 * time.Second}

// AuditCheck implements core.AuditLog.
func (s *Service) AuditCheck(context.Context, *core.RequestCtx, time.Time) (core.AuditCheck, error) {
	return core.AuditCheck{}, nil
}
