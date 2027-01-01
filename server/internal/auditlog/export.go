package auditlog

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// AuditExport implements core.AuditLog.
func (s *Service) AuditExport(context.Context, *core.RequestCtx, core.AuditFilter, string) (core.AuditPages, error) {
	return func(context.Context) ([]core.AuditView, bool, error) { return nil, false, nil }, errors.ErrUnsupported
}
