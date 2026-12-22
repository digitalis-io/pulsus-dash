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

// The notification policy statements (#575, T11 §4.6).

// PolicyRow is one stored policy version.
type PolicyRow struct {
	Version   int64
	Tree      []byte
	CreatedAt time.Time
	CreatedBy core.Actor
}

func policyRow(v int64, tree string, at pgtype.Timestamptz, kind string, by pgtype.UUID) PolicyRow {
	r := PolicyRow{Version: v, Tree: []byte(tree), CreatedAt: at.Time, CreatedBy: core.Actor{Kind: core.ActorKind(kind)}}
	if by.Valid {
		r.CreatedBy.ID = uuid.UUID(by.Bytes)
	}
	return r
}

// LockRouting takes the organisation's routing lock for the transaction (a save, and the in-use
// trigger of a contact point delete, serialise on it).
func (t *OrgTx) LockRouting(ctx context.Context) error {
	if err := t.q.LockRouting(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: routing lock: %w", err)
	}
	return nil
}

// PolicyHead returns the highest version, or false when none is saved.
func (t *OrgTx) PolicyHead(ctx context.Context) (PolicyRow, bool, error) {
	r, err := t.q.PolicyHead(ctx, pgUUID(t.org))
	if errors.Is(err, pgx.ErrNoRows) {
		return PolicyRow{}, false, nil
	}
	if err != nil {
		return PolicyRow{}, false, fmt.Errorf("store: policy head: %w", err)
	}
	return policyRow(r.Version, r.Tree, r.CreatedAt, r.CreatedByKind, r.CreatedBy), true, nil
}

// PolicyVersion returns the version, or false when it is not stored.
func (t *OrgTx) PolicyVersion(ctx context.Context, version int64) (PolicyRow, bool, error) {
	r, err := t.q.PolicyVersion(ctx, dbgen.PolicyVersionParams{OrgID: pgUUID(t.org), Version: version})
	if errors.Is(err, pgx.ErrNoRows) {
		return PolicyRow{}, false, nil
	}
	if err != nil {
		return PolicyRow{}, false, fmt.Errorf("store: policy version: %w", err)
	}
	return policyRow(r.Version, r.Tree, r.CreatedAt, r.CreatedByKind, r.CreatedBy), true, nil
}

// InsertPolicy writes a version; false when that version exists already.
func (t *OrgTx) InsertPolicy(ctx context.Context, r PolicyRow) (bool, error) {
	by := pgtype.UUID{}
	if r.CreatedBy.ID != uuid.Nil {
		by = pgUUID(r.CreatedBy.ID)
	}
	_, err := t.q.InsertPolicy(ctx, dbgen.InsertPolicyParams{OrgID: pgUUID(t.org), Version: r.Version, Tree: string(r.Tree),
		CreatedAt: stamp(r.CreatedAt), CreatedByKind: string(r.CreatedBy.Kind), CreatedBy: by})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("store: insert policy: %w", err)
	}
	return true, nil
}

// PrunePolicies deletes the versions below below.
func (t *OrgTx) PrunePolicies(ctx context.Context, below int64) (int64, error) {
	n, err := t.q.PrunePolicies(ctx, dbgen.PrunePoliciesParams{OrgID: pgUUID(t.org), Below: below})
	if err != nil {
		return 0, fmt.Errorf("store: prune policies: %w", err)
	}
	return n, nil
}

// RoutedPolicyVersion is the version the dispatcher routes by (0 before its first switch).
func (t *OrgTx) RoutedPolicyVersion(ctx context.Context) (int64, error) {
	v, err := t.q.RoutedPolicyVersion(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: routed policy version: %w", err)
	}
	return v, nil
}

// LiveContactPoint is a live contact point as routing sees it; Sends is whether it has an enabled
// integration.
type LiveContactPoint struct {
	UID, Name string
	Default   bool
	Sends     bool
}

// LiveContactPoints lists the organisation's live contact points by uid.
func (t *OrgTx) LiveContactPoints(ctx context.Context) ([]LiveContactPoint, error) {
	rows, err := t.q.LiveContactPoints(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: live contact points: %w", err)
	}
	out := make([]LiveContactPoint, 0, len(rows))
	for _, r := range rows {
		out = append(out, LiveContactPoint{UID: r.Uid, Name: r.Name, Default: r.IsDefault, Sends: r.Sends})
	}
	return out, nil
}

// PolicyRefs are what names a contact point: policy versions in [routed, head] and groups.
type PolicyRefs struct {
	Versions []int64
	Groups   int64
}

// PolicyRefsInUse lists what names the contact point uid.
func (t *OrgTx) PolicyRefsInUse(ctx context.Context, uid string) (PolicyRefs, error) {
	r, err := t.q.PolicyRefsInUse(ctx, dbgen.PolicyRefsInUseParams{OrgID: pgUUID(t.org), Uid: uid})
	if err != nil {
		return PolicyRefs{}, fmt.Errorf("store: policy refs: %w", err)
	}
	return PolicyRefs{Versions: r.Versions, Groups: r.Groups}, nil
}

// RuleIDAnyByUID is the rule's id, deleted or not; false when no rule has the uid.
func (t *OrgTx) RuleIDAnyByUID(ctx context.Context, uid string) (uuid.UUID, bool, error) {
	id, err := t.q.RuleIDAnyByUID(ctx, dbgen.RuleIDAnyByUIDParams{OrgID: pgUUID(t.org), Uid: uid})
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, false, nil
	}
	if err != nil {
		return uuid.Nil, false, fmt.Errorf("store: rule by uid: %w", err)
	}
	return uuid.UUID(id.Bytes), true, nil
}
