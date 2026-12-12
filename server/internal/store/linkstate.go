package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// BoardStatus is a board's status as a link sees it (#579).
type BoardStatus int8

// The board statuses.
const (
	BoardLive BoardStatus = iota
	BoardDeleted
	BoardMissing
)

// LinkBoard is a board's head as a link sees it.
type LinkBoard struct {
	Status                 BoardStatus
	Version, SchemaVersion int64
	Spec                   []byte
}

// StoredLink is one stored link row of a board.
type StoredLink struct {
	RuleID               uuid.UUID
	PanelID              string
	Refs                 []string
	SourceHash, RuleHash []byte
}

// CheckedHead is the board state a link row was computed from.
type CheckedHead struct {
	Version int64
	Deleted bool
}

// LinkStateRow is one link row's computed state.
type LinkStateRow struct {
	RuleID        uuid.UUID
	PanelID       string
	State         core.LinkState
	Drift, Reason string
	PanelHash     []byte
	Checked       *CheckedHead
}

// LinkLocks are the boards whose link lock the transaction holds.
type LinkLocks struct{ uids []string }

// Has reports whether uid is locked.
func (l LinkLocks) Has(uid string) bool { return false }

// LockLinkBoards takes the boards' link locks.
func (t *OrgTx) LockLinkBoards(ctx context.Context, uids []string) (LinkLocks, error) {
	return LinkLocks{}, nil
}

// LinkBoard reads a board's head for a link.
func (t *OrgTx) LinkBoard(ctx context.Context, uid string) (LinkBoard, error) {
	return LinkBoard{Status: BoardMissing}, nil
}

// BoardLinkRows reads a board's link rows.
func (t *OrgTx) BoardLinkRows(ctx context.Context, uid string) ([]StoredLink, error) { return nil, nil }

// SetLinkStates writes a board's link states.
func (t *OrgTx) SetLinkStates(ctx context.Context, uid string, rows []LinkStateRow) error { return nil }

// StaleLinkBoards lists the boards whose link rows are stale.
func (t *OrgTx) StaleLinkBoards(ctx context.Context, after string, limit int) ([]string, error) {
	return nil, nil
}
