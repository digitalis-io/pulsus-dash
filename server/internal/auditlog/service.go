// Package auditlog reads the audit log for people.
package auditlog

import (
	"context"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Service implements core.AuditLog.
type Service struct{}

// New is not there yet.
func New(*store.Db) *Service { return &Service{} }

// AuditEntries is not there yet.
func (s *Service) AuditEntries(context.Context, *core.RequestCtx, core.AuditFilter, int) ([]core.AuditView, bool, error) {
	return nil, false, nil
}

// AuditEntry is not there yet.
func (s *Service) AuditEntry(context.Context, *core.RequestCtx, time.Time) (core.AuditView, error) {
	return core.AuditView{}, core.ErrNotFound
}
