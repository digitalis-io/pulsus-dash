package store

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The rule import's statements (#682 §3.3): the targets of a stream's uids, their row locks
// without waiting, the per-uid advisory locks, a deleted rule's restore and a folder by uid.

// ImportTarget is a rule of the organisation with a document's uid, live or deleted: its head
// (version, ETag, spec at its schema version, content hash and the spec's owner team), its
// managing source ("" none) and its folder's uid.
type ImportTarget struct {
	ID                           uuid.UUID
	UID, ManagedBy, Folder       string
	OwnerTeam                    string
	Deleted                      bool
	ETag, Version, SchemaVersion int64
	Spec, ContentHash            []byte
}

// ImportTargets reads the rules with the uids, live or deleted, by uid in byte order.
func (t *OrgTx) ImportTargets(ctx context.Context, uids []string) ([]ImportTarget, error) {
	rows, err := t.q.ImportTargets(ctx, dbgen.ImportTargetsParams{OrgID: pgUUID(t.org), Uids: nonNil(uids)})
	if err != nil {
		return nil, fmt.Errorf("store: import targets: %w", err)
	}
	out := make([]ImportTarget, 0, len(rows))
	for _, r := range rows {
		out = append(out, ImportTarget{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, ManagedBy: r.ManagedBy, Folder: r.FolderUid,
			OwnerTeam: r.OwnerTeam, Deleted: r.Deleted, ETag: r.Etag, Version: r.HeadVersion, SchemaVersion: r.SchemaVersion,
			Spec: r.Spec, ContentHash: r.ContentHash})
	}
	return out, nil
}

// LockImportTargets reads the rules with the uids as ImportTargets does, each under its row lock
// (FOR UPDATE). It never waits: a row another transaction holds is left out (SKIP LOCKED).
func (t *OrgTx) LockImportTargets(ctx context.Context, uids []string) ([]ImportTarget, error) {
	rows, err := t.q.LockImportTargets(ctx, dbgen.LockImportTargetsParams{OrgID: pgUUID(t.org), Uids: nonNil(uids)})
	if err != nil {
		return nil, fmt.Errorf("store: lock import targets: %w", err)
	}
	out := make([]ImportTarget, 0, len(rows))
	for _, r := range rows {
		out = append(out, ImportTarget{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, ManagedBy: r.ManagedBy, Folder: r.FolderUid,
			OwnerTeam: r.OwnerTeam, Deleted: r.Deleted, ETag: r.Etag, Version: r.HeadVersion, SchemaVersion: r.SchemaVersion,
			Spec: r.Spec, ContentHash: r.ContentHash})
	}
	return out, nil
}

// LockImportUIDs takes the advisory lock of each distinct uid, one statement each, in byte order,
// waiting for each: imports of overlapping uids serialise and never deadlock.
func (t *OrgTx) LockImportUIDs(ctx context.Context, uids []string) error {
	sorted := slices.Clone(uids)
	slices.Sort(sorted)
	for _, uid := range slices.Compact(sorted) {
		if err := t.q.LockImportUID(ctx, dbgen.LockImportUIDParams{OrgID: pgUUID(t.org), Uid: uid}); err != nil {
			return fmt.Errorf("store: lock import uid: %w", err)
		}
	}
	return nil
}

// RestoreRule brings a deleted rule back at version, titled title and of kind, paused, with its
// ETag and evaluation epoch moved, and records the deletion it ends (#666); false when the rule is
// not deleted.
func (t *OrgTx) RestoreRule(ctx context.Context, id uuid.UUID, version int64, title, kind string, paused bool) (bool, error) {
	// The deletion this restore ends, as an interval the state at a past time reads (#666).
	if err := t.q.RecordRuleDeletion(ctx, dbgen.RecordRuleDeletionParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return false, fmt.Errorf("store: record rule deletion: %w", err)
	}
	n, err := t.q.RestoreRule(ctx, dbgen.RestoreRuleParams{OrgID: pgUUID(t.org), ID: pgUUID(id), HeadVersion: version, Title: title, Kind: kind, Paused: paused})
	if err != nil {
		return false, fmt.Errorf("store: restore rule: %w", err)
	}
	if err := t.q.ResetInstances(ctx, dbgen.ResetInstancesParams{OrgID: pgUUID(t.org), RuleID: pgUUID(id)}); err != nil {
		return false, fmt.Errorf("store: reset instances: %w", err)
	}
	return n == 1, nil
}

// FolderID is the id of the organisation's folder with the uid and whether it is deleted, or
// core.ErrNotFound.
func (t *OrgTx) FolderID(ctx context.Context, uid string) (id uuid.UUID, deleted bool, err error) {
	r, err := t.q.FolderIDByUID(ctx, dbgen.FolderIDByUIDParams{OrgID: pgUUID(t.org), Uid: uid})
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.UUID{}, false, core.ErrNotFound
	}
	if err != nil {
		return uuid.UUID{}, false, fmt.Errorf("store: folder by uid: %w", err)
	}
	return uuid.UUID(r.ID.Bytes), r.Deleted, nil
}
