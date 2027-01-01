package store

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The link states' statements (#579, T16-032, T11 §4.6): every one runs in the caller's
// organisation-bound transaction.

// BoardStatus is a board as a link sees it: live, soft-deleted, or missing (no board of the
// organisation has the uid).
type BoardStatus int8

// The board statuses.
const (
	BoardLive BoardStatus = iota
	BoardDeleted
	BoardMissing
)

// LinkBoard is a board's head as a link sees it: its status, its head version (0 when missing)
// and, when live, its title and its head spec with its schema version. A personal board is
// missing (ALR-101).
type LinkBoard struct {
	Status                 BoardStatus
	Title                  string
	Version, SchemaVersion int64
	Spec                   []byte
}

// StoredLink is one stored link row of a board: its rule, panel and refs, and the source and
// rule query hashes it is evaluated with. Gone: it was made for a board that is deleted, whether or not another has its uid now.
type StoredLink struct {
	RuleID               uuid.UUID
	PanelID              string
	Refs                 []string
	SourceHash, RuleHash []byte
	Gone                 bool
}

// CheckedHead is the board state a link row was computed from (#579): the head version and
// whether the board was deleted; (0, false) for a missing board. A nil *CheckedHead is an
// unverified row.
type CheckedHead struct {
	Version int64
	Deleted bool
}

// LinkStateRow is one link row's computed state (T16 Table 4.17a): Drift for drifted, Reason for
// unlinked, PanelHash for inSync and drifted, Checked nil for unverified.
type LinkStateRow struct {
	RuleID        uuid.UUID
	PanelID       string
	State         core.LinkState
	Drift, Reason string
	PanelHash     []byte
	Checked       *CheckedHead
}

// LinkLocks are the boards whose link lock the transaction holds (LockLinkBoards), in byte order.
type LinkLocks struct{ uids []string }

// Has reports whether the transaction holds the link lock of the board uid.
func (l LinkLocks) Has(uid string) bool {
	_, ok := slices.BinarySearch(l.uids, uid)
	return ok
}

// errLinkLocksTaken is a second LockLinkBoards in one transaction: the lock order allows one.
var errLinkLocksTaken = errors.New("store: the link locks are taken once per transaction")

// LockLinkBoards takes the link locks of the distinct uids in byte order, waiting for each (a
// transaction-scoped advisory lock on the organisation and the uid). It is called at most once
// per transaction (a second call is an error), after the transaction's row locks and before any
// board read for a link state, so writers that lock several boards never deadlock (#579 §4).
func (t *OrgTx) LockLinkBoards(ctx context.Context, uids []string) (LinkLocks, error) {
	if t.linkLocked {
		return LinkLocks{}, errLinkLocksTaken
	}
	t.linkLocked = true
	sorted := slices.Clone(uids)
	slices.Sort(sorted)
	sorted = slices.Compact(sorted)
	for _, uid := range sorted {
		if err := t.q.LockLinkBoard(ctx, dbgen.LockLinkBoardParams{OrgID: pgUUID(t.org), Uid: uid}); err != nil {
			return LinkLocks{}, fmt.Errorf("store: lock link board: %w", err)
		}
	}
	return LinkLocks{uids: sorted}, nil
}

// LinkBoard reads the board uid as a link sees it; a uid no board of the organisation has is
// BoardMissing (never core.ErrNotFound), and so is one in a Personal area.
func (t *OrgTx) LinkBoard(ctx context.Context, uid string) (LinkBoard, error) {
	rows, err := t.q.LinkBoard(ctx, dbgen.LinkBoardParams{OrgID: pgUUID(t.org), Uid: uid})
	if err != nil {
		return LinkBoard{}, fmt.Errorf("store: link board: %w", err)
	}
	if len(rows) == 0 {
		return LinkBoard{Status: BoardMissing}, nil
	}
	r := rows[0]
	if r.Deleted {
		return LinkBoard{Status: BoardDeleted, Version: r.HeadVersion}, nil
	}
	return LinkBoard{Status: BoardLive, Title: r.Title, Version: r.HeadVersion, SchemaVersion: r.SchemaVersion, Spec: r.Spec}, nil
}

// BoardLinkRows returns the board's stored link rows, by rule then panel.
func (t *OrgTx) BoardLinkRows(ctx context.Context, uid string) ([]StoredLink, error) {
	rows, err := t.q.BoardLinkRows(ctx, dbgen.BoardLinkRowsParams{OrgID: pgUUID(t.org), BoardUid: uid})
	if err != nil {
		return nil, fmt.Errorf("store: board link rows: %w", err)
	}
	out := make([]StoredLink, 0, len(rows))
	for _, r := range rows {
		out = append(out, StoredLink{RuleID: uuid.UUID(r.RuleID.Bytes), PanelID: r.PanelID, Refs: r.Refs,
			SourceHash: r.SourceQueryHash, RuleHash: r.RuleQueryHash, Gone: r.BoardGone})
	}
	return out, nil
}

// MarkGoneLinks marks the links to the board uid, which is deleted: they don't bind to the next board of the uid. board is the one they were made for,
// uuid.Nil when nobody knows. The caller holds the uid's link lock.
func (t *OrgTx) MarkGoneLinks(ctx context.Context, uid string, board uuid.UUID) error {
	if err := t.q.MarkGoneLinks(ctx, dbgen.MarkGoneLinksParams{OrgID: pgUUID(t.org), Uid: uid, Board: nullUUID(board)}); err != nil {
		return fmt.Errorf("store: mark gone links: %w", err)
	}
	return nil
}

// UnmarkGoneLinks makes the links that were made for the board, which came back with the uid, links to it again. The caller holds the uid's link lock.
func (t *OrgTx) UnmarkGoneLinks(ctx context.Context, uid string, board uuid.UUID) error {
	if err := t.q.UnmarkGoneLinks(ctx, dbgen.UnmarkGoneLinksParams{OrgID: pgUUID(t.org), Uid: uid, Board: pgUUID(board)}); err != nil {
		return fmt.Errorf("store: unmark gone links: %w", err)
	}
	return nil
}

// RuleLink is a link that a live rule has to a board, with the rule and its state, one of core.RuleStates.
type RuleLink struct {
	StoredLink
	Rule         core.RuleAuthzRef
	Title, State string
}

// BoardRuleLinks is the links that live rules have to the board uid, by the rules' titles.
func (t *OrgTx) BoardRuleLinks(ctx context.Context, uid string) ([]RuleLink, error) {
	rows, err := t.q.BoardRuleLinks(ctx, dbgen.BoardRuleLinksParams{OrgID: pgUUID(t.org), Uid: uid})
	if err != nil {
		return nil, fmt.Errorf("store: board rule links: %w", err)
	}
	out := make([]RuleLink, 0, len(rows))
	for _, r := range rows {
		id := uuid.UUID(r.ID.Bytes)
		out = append(out, RuleLink{Rule: core.RuleAuthzRef{ID: id, UID: r.Uid, OwnerTeam: r.OwnerTeam}, Title: r.Title, State: r.State,
			StoredLink: StoredLink{RuleID: id, PanelID: r.PanelID, Refs: r.Refs, SourceHash: r.SourceQueryHash, RuleHash: r.RuleQueryHash, Gone: r.BoardGone}})
	}
	return out, nil
}

// GoneLink is a marked link of a rule, with the source it was made with and the board it was made for, uuid.Nil when nobody knows.
type GoneLink struct {
	Board, Panel  string
	SourceVersion int64
	SourceHash    []byte
	For           uuid.UUID
}

// GoneLinks is the rule's links whose board is deleted, whether or not another has its uid now.
func (t *OrgTx) GoneLinks(ctx context.Context, rule uuid.UUID) ([]GoneLink, error) {
	rows, err := t.q.GoneLinks(ctx, dbgen.GoneLinksParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule)})
	if err != nil {
		return nil, fmt.Errorf("store: gone links: %w", err)
	}
	out := make([]GoneLink, 0, len(rows))
	for _, r := range rows {
		out = append(out, GoneLink{Board: r.BoardUid, Panel: r.PanelID, SourceVersion: r.SourceBoardVersion, SourceHash: r.SourceQueryHash,
			For: uuid.UUID(r.BoardGoneID.Bytes)})
	}
	return out, nil
}

// SetLinkStates writes the computed states of the board's rows in one statement; a row the board
// no longer has is skipped.
func (t *OrgTx) SetLinkStates(ctx context.Context, uid string, rows []LinkStateRow) error {
	if len(rows) == 0 {
		return nil
	}
	n := len(rows)
	p := dbgen.SetLinkStatesParams{OrgID: pgUUID(t.org), Uid: uid, RuleIds: make([]pgtype.UUID, 0, n),
		PanelIds: make([]string, 0, n), States: make([]string, 0, n), Drifts: make([]string, 0, n),
		Reasons: make([]string, 0, n), PanelHashes: make([][]byte, 0, n), Cvs: make([]int64, 0, n), Cds: make([]bool, 0, n)}
	for _, r := range rows {
		var cv int64
		var cd bool
		if r.Checked != nil {
			cv, cd = r.Checked.Version, r.Checked.Deleted
		}
		p.RuleIds = append(p.RuleIds, pgUUID(r.RuleID))
		p.PanelIds = append(p.PanelIds, r.PanelID)
		p.States = append(p.States, string(r.State))
		p.Drifts = append(p.Drifts, r.Drift)
		p.Reasons = append(p.Reasons, r.Reason)
		p.PanelHashes = append(p.PanelHashes, r.PanelHash)
		p.Cvs = append(p.Cvs, cv)
		p.Cds = append(p.Cds, cd)
	}
	if err := t.q.SetLinkStates(ctx, p); err != nil {
		return fmt.Errorf("store: set link states: %w", err)
	}
	return nil
}

// staleLinkBoardsMax bounds StaleLinkBoards' limit.
const staleLinkBoardsMax = 1000

// StaleLinkBoards returns at most limit (1…1000) board uids after the cursor after ("" from the
// first), in byte order, that have a link row whose checked head is not the board's committed
// head: NULL (unverified, or written by the previous release), an older version, or another
// deleted flag.
func (t *OrgTx) StaleLinkBoards(ctx context.Context, after string, limit int) ([]string, error) {
	uids, err := t.q.StaleLinkBoards(ctx, dbgen.StaleLinkBoardsParams{OrgID: pgUUID(t.org), After: after,
		Lim: int32(min(max(limit, 1), staleLinkBoardsMax))}) //nolint:gosec // clamped to 1…1000
	if err != nil {
		return nil, fmt.Errorf("store: stale link boards: %w", err)
	}
	return uids, nil
}

// linkCheck is a link row's checked head as the insert's parameters (NULL when unverified).
func linkCheck(c *CheckedHead) (pgtype.Int8, pgtype.Bool) {
	if c == nil {
		return pgtype.Int8{}, pgtype.Bool{}
	}
	return pgtype.Int8{Int64: c.Version, Valid: true}, pgtype.Bool{Bool: c.Deleted, Valid: true}
}
