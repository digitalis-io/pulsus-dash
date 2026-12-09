package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Per-organisation retention classes (#641): stubs until the implementation lands.

var errRetentionStub = errors.New("store: retention classes not implemented")

// RetentionRow is an organisation's policy of one domain.
type RetentionRow struct {
	Domain        string
	Class         int64
	ChangedAt     time.Time
	Floor         time.Time
	FloorMin      *time.Time
	ConvergedAt   *time.Time
	Purged, Moved int64
}

// RetentionWork is one (policy, converge unit) pair of the rotation.
type RetentionWork struct {
	Org       core.OrgID
	Domain    core.RetentionDomain
	Unit      string
	ChangedAt time.Time
	Converged bool
}

// RetentionPolicies is a stub.
func (t *OrgTx) RetentionPolicies(context.Context, []string) ([]RetentionRow, error) {
	return nil, errRetentionStub
}

// EnsureRetentionPolicy is a stub.
func (t *OrgTx) EnsureRetentionPolicy(context.Context, string, int64) error { return errRetentionStub }

// LockRetentionPolicy is a stub.
func (t *OrgTx) LockRetentionPolicy(context.Context, string) (RetentionRow, error) {
	return RetentionRow{}, errRetentionStub
}

// SetRetentionClass is a stub.
func (t *OrgTx) SetRetentionClass(context.Context, string, int64, uuid.UUID) (RetentionRow, error) {
	return RetentionRow{}, errRetentionStub
}

// MarkRetentionConverged is a stub.
func (t *OrgTx) MarkRetentionConverged(context.Context, string, time.Time, []string) (RetentionRow, bool, error) {
	return RetentionRow{}, false, errRetentionStub
}

// ConvergeRetention is a stub.
func (t *OrgTx) ConvergeRetention(context.Context, string, int) (int64, int64, bool, error) {
	return 0, 0, false, errRetentionStub
}

// TouchRetentionProgress is a stub.
func (t *OrgTx) TouchRetentionProgress(context.Context, string, string) error {
	return errRetentionStub
}

// MaintainAlertingPartitions is a stub.
func (t *OrgTx) MaintainAlertingPartitions(context.Context) (PartitionReport, error) {
	return PartitionReport{}, errRetentionStub
}

// RetentionPending is a stub.
func (d *Db) RetentionPending(context.Context) ([]RetentionWork, error) { return nil, errRetentionStub }
