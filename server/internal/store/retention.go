package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// Per-organisation retention classes (#641, T11-009, T11-010): the policy rows, the converge
// batches and the rotation of the converge job.

// RetentionRow is an organisation's policy of one domain. ChangedAt is zero for a domain without
// a row (the default class); ConvergedAt is nil while rows of an earlier class may remain.
type RetentionRow struct {
	Domain        string
	Class         int64
	ChangedAt     time.Time
	Floor         time.Time
	FloorMin      *time.Time
	ConvergedAt   *time.Time
	Purged, Moved int64
	// BackUntil and BackFloor: until when a longer class shows entries down to that floor again (the audit log).
	BackUntil, BackFloor *time.Time
}

// RetentionWork is one (policy, converge unit) pair of the rotation.
type RetentionWork struct {
	Org       core.OrgID
	Domain    core.RetentionDomain
	Unit      string
	ChangedAt time.Time
	Converged bool
}

func retentionRow(domain string, class int64, changed, floorMin, converged, floor pgtype.Timestamptz, purged, moved int64) RetentionRow {
	return RetentionRow{Domain: domain, Class: class, ChangedAt: pgTime(changed), Floor: pgTime(floor), FloorMin: tsPtr(floorMin),
		ConvergedAt: tsPtr(converged), Purged: purged, Moved: moved}
}

func (r RetentionRow) back(until, floor pgtype.Timestamptz) RetentionRow {
	r.BackUntil, r.BackFloor = tsPtr(until), tsPtr(floor)
	return r
}

// RetentionPolicies returns the bound organisation's policy of each domain, in the order given:
// its row, or the default class (ChangedAt zero) without one.
func (t *OrgTx) RetentionPolicies(ctx context.Context, domains []string) ([]RetentionRow, error) {
	rows, err := t.q.RetentionPolicies(ctx, domains)
	if err != nil {
		return nil, fmt.Errorf("store: retention policies: %w", err)
	}
	out := make([]RetentionRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, retentionRow(r.Domain, r.Rclass, r.ChangedAt, r.FloorMin, r.ConvergedAt, r.Floor, r.PurgedRows, r.MovedRows).back(r.BackUntil, r.BackFloor))
	}
	return out, nil
}

// EnsureRetentionPolicy inserts the domain's row at the default class (converged) when there is
// none.
func (t *OrgTx) EnsureRetentionPolicy(ctx context.Context, domain string, defaultClass int64) error {
	if err := t.q.EnsureRetentionPolicy(ctx, dbgen.EnsureRetentionPolicyParams{Domain: domain, Rclass: defaultClass}); err != nil {
		return fmt.Errorf("store: ensure retention policy: %w", err)
	}
	return nil
}

// LockRetentionPolicy reads the domain's row FOR UPDATE; pgx.ErrNoRows without one.
func (t *OrgTx) LockRetentionPolicy(ctx context.Context, domain string) (RetentionRow, error) {
	r, err := t.q.LockRetentionPolicy(ctx, domain)
	if err != nil {
		return RetentionRow{}, fmt.Errorf("store: lock retention policy: %w", err)
	}
	return retentionRow(r.Domain, r.Rclass, r.ChangedAt, r.FloorMin, r.ConvergedAt, r.Floor, r.PurgedRows, r.MovedRows), nil
}

// SetRetentionClass changes the domain's class (the row must exist and be locked): unconverged,
// counters reset, floor_min kept or raised for a longer class.
func (t *OrgTx) SetRetentionClass(ctx context.Context, domain string, class int64, by uuid.UUID) (RetentionRow, error) {
	r, err := t.q.SetRetentionClass(ctx, dbgen.SetRetentionClassParams{Rclass: class, ChangedBy: nullUUID(by), Domain: domain})
	if err != nil {
		return RetentionRow{}, fmt.Errorf("store: set retention class: %w", err)
	}
	return retentionRow(r.Domain, r.Rclass, r.ChangedAt, r.FloorMin, r.ConvergedAt, r.Floor, r.PurgedRows, r.MovedRows), nil
}

// MarkRetentionConverged marks the policy version changedAt converged when every unit was found
// clean under it. marked is false when it was not (not clean yet, a newer version, or already
// marked).
func (t *OrgTx) MarkRetentionConverged(ctx context.Context, domain string, changedAt time.Time, units []string) (RetentionRow, bool, error) {
	r, err := t.q.MarkRetentionConverged(ctx, dbgen.MarkRetentionConvergedParams{Domain: domain,
		ChangedAt: pgtype.Timestamptz{Time: changedAt, Valid: true}, Units: units})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return RetentionRow{}, false, nil
	case err != nil:
		return RetentionRow{}, false, fmt.Errorf("store: mark retention converged: %w", err)
	}
	return RetentionRow{Domain: domain, Class: r.Rclass, ChangedAt: changedAt, Purged: r.PurgedRows, Moved: r.MovedRows}, true, nil
}

// ConvergeRetention runs one converge batch of the bound organisation for unit
// (pulsus_retention_converge): rows purged and moved, and whether rows of another class remain.
func (t *OrgTx) ConvergeRetention(ctx context.Context, unit string, lim int) (purged, moved int64, remaining bool, err error) {
	r, err := t.q.ConvergeRetention(ctx, dbgen.ConvergeRetentionParams{Unit: unit, Lim: int32(min(max(lim, 0), 10000))}) //nolint:gosec // clamped to 0–10000
	if err != nil {
		return 0, 0, false, fmt.Errorf("store: converge retention %s: %w", unit, err)
	}
	return r.Purged, r.Moved, r.Remaining, nil
}

// TouchRetentionProgress records a failed visit of (domain, unit): not clean, worked now.
func (t *OrgTx) TouchRetentionProgress(ctx context.Context, domain, unit string) error {
	if err := t.q.TouchRetentionProgress(ctx, dbgen.TouchRetentionProgressParams{Tbl: unit, Domain: domain}); err != nil {
		return fmt.Errorf("store: touch retention progress: %w", err)
	}
	return nil
}

// MaintainAlertingPartitions runs the alerting maintenance inside the transaction (a retention
// change creates its class's leaves before it commits). A lock timeout is SQLSTATE 55P03.
func (t *OrgTx) MaintainAlertingPartitions(ctx context.Context) (PartitionReport, error) {
	r, err := t.q.MaintainAlertingPartitionsTx(ctx)
	if err != nil {
		return PartitionReport{}, fmt.Errorf("store: alerting partitions: %w", err)
	}
	return PartitionReport{Created: int(r.Created), Dropped: int(r.Dropped), Held: int(r.Held), Busy: int(r.Busy)}, nil
}

// LockAuditPartitions takes the lock under which months of the audit log are dropped, until the transaction ends: a drop goes by the policies from before or after it, and a
// change of them knows what is gone.
func (t *OrgTx) LockAuditPartitions(ctx context.Context) error {
	if err := t.q.LockAuditPartitions(ctx); err != nil {
		return fmt.Errorf("store: lock audit partitions: %w", err)
	}
	return nil
}

// SetAuditRetention changes the class of the audit log; the row must exist and the partitions be locked (LockAuditPartitions). What a shorter class hides can be taken back for
// core.AuditRetentionBack.
func (t *OrgTx) SetAuditRetention(ctx context.Context, class int64, by uuid.UUID) (RetentionRow, error) {
	r, err := t.q.SetAuditRetention(ctx, dbgen.SetAuditRetentionParams{Rclass: class, ChangedBy: nullUUID(by),
		BackFor: pgtype.Interval{Microseconds: core.AuditRetentionBack.Microseconds(), Valid: true}})
	if err != nil {
		return RetentionRow{}, fmt.Errorf("store: set audit retention: %w", err)
	}
	return retentionRow(r.Domain, r.Rclass, r.ChangedAt, r.FloorMin, r.ConvergedAt, r.Floor, r.PurgedRows, r.MovedRows).back(r.BackUntil, r.BackFloor), nil
}

// AuditEntriesGoing is the floor that the class would give the audit log, and how many of the entries seen now are below it, up to lim.
func (t *OrgTx) AuditEntriesGoing(ctx context.Context, class int64, lim int32) (time.Time, int64, error) {
	r, err := t.q.AuditEntriesGoing(ctx, dbgen.AuditEntriesGoingParams{Rclass: class, Lim: lim})
	if err != nil {
		return time.Time{}, 0, fmt.Errorf("store: audit entries going: %w", err)
	}
	return pgTime(r.Floor), r.Entries, nil
}
