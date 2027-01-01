package store

import (
	"context"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// AuditReadTimeout is the most that one read of the audit log takes.
const AuditReadTimeout = 5 * time.Second

// AuditRow is an entry of the audit log as it is read.
type AuditRow struct {
	core.AuditEvent
	HasDiff bool
}

// AuditEntries is not there yet.
func (t *OrgTx) AuditEntries(context.Context, core.AuditFilter, int) ([]AuditRow, bool, error) {
	return nil, false, nil
}

// AuditEntry is not there yet.
func (t *OrgTx) AuditEntry(context.Context, time.Time) (AuditRow, error) {
	return AuditRow{}, core.ErrNotFound
}
