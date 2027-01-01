package core

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// The history of boards (#990, SRF-023, T11-029 to T11-031).

// BoardEventsMax is the most moves and deletions that one page of a history has.
const BoardEventsMax = 200

// ErrVersionsAway is a source of old specs that doesn't answer now; the versions themselves are known.
var ErrVersionsAway = errors.New("the earlier versions of boards can't be read now")

// Why the spec of a version can't be read: a newer release wrote it, today's rules refuse it, or its source no longer has it.
const (
	UnreadableNewer   = "newer"
	UnreadableInvalid = "invalid"
	UnreadableGone    = "gone"
)

// VersionUnreadableError is a version whose spec can't be read where it is needed; nothing was written.
type VersionUnreadableError struct {
	Why     string
	Version int64
}

func (e *VersionUnreadableError) Error() string {
	return fmt.Sprintf("version %d can't be read", e.Version)
}

// BoardVersionInfo is a version as a history shows it to the caller. Bare is one that they see only because it was live when the board came to
// Shared: without Source, Message, ImportName, RestoredFrom and Changes. ImportName is the file that an import
// was made from, "" for none. Changes is JSON, {"items": […], "more": n} (spec.ChangeList), nil when it isn't known or
// would name what they may not see. Others says that whoever else may open the board sees the version too, be it only as it was live: Private alone says where
// it was written, not who sees it.
type BoardVersionInfo struct {
	Version, SchemaVersion int64
	CreatedAt              time.Time
	Author                 Actor
	Private, Others, Bare  bool
	Source, Message        string
	ImportName             string
	RestoredFrom           int64
	Changes                []byte
}

// BoardHistoryEvent is a move, a deletion or a return. Version is the board's at that moment. From and To are the titles on the way to a folder in Shared, from the
// top, empty for the top itself and nil for a folder in Personal.
type BoardHistoryEvent struct {
	Kind             string
	Version          int64
	At               time.Time
	Author           Actor
	Private          bool
	FromArea, ToArea string
	From, To         []string
}

// HistoryBoard is the board a history is of, which may be a deleted one. ETag is its head's.
type HistoryBoard struct {
	UID, Title    string
	Version, ETag int64
	Deleted       bool
}

// BoardHistoryPage is some versions of a board, newest first, and what happened between them; More says that older ones are left.
type BoardHistoryPage struct {
	Board  HistoryBoard
	Items  []BoardVersionInfo
	Events []BoardHistoryEvent
	More   bool
}

// BoardVersion is one version with its spec, as the newest schema has it; or Unreadable says why there is none.
type BoardVersion struct {
	BoardVersionInfo
	Spec       []byte
	Unreadable string
}

// BoardDiff is what differs from one version to another: every fact, as in BoardVersionInfo.Changes, and the RFC 6902 patch of the specs.
type BoardDiff struct {
	From, To       int64
	Changes, Patch []byte
}

// BoardHistory is the history half of the boards service. A board that the caller may not see, a deleted one for whoever may not edit boards, and a version that is
// hidden from them are all ErrNotFound, like a uid or a number that never was.
type BoardHistory interface {
	// ListBoardVersions is at most limit versions older than before, 0 for the newest.
	ListBoardVersions(ctx context.Context, rc *RequestCtx, uid string, before int64, limit int) (BoardHistoryPage, error)
	GetBoardVersion(ctx context.Context, rc *RequestCtx, uid string, version int64) (BoardVersion, error)
	// DiffBoardVersions may be a *VersionUnreadableError.
	DiffBoardVersions(ctx context.Context, rc *RequestCtx, uid string, from, to int64) (BoardDiff, error)
}
