package auditlog

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// AuditCopy implements core.AuditLog.
func (s *Service) AuditCopy(ctx context.Context, rc *core.RequestCtx) (core.AuditCopy, error) {
	return core.AuditCopy{}, nil
}
