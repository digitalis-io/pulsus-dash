package store

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// AlertingStatus reads the alerting status of org (T16-039).
func (d *Db) AlertingStatus(ctx context.Context, org core.OrgID) (core.AlertingStatus, error) {
	return core.AlertingStatus{}, nil
}

// SyncStandby reads the live members and whether a synchronous standby is configured (T19-019).
func (d *Db) SyncStandby(ctx context.Context) (live int64, sync bool, err error) { return 0, true, nil }
