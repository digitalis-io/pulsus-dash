package core

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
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

// ErrVersionPrivate is a restore of a version that was written in private into a board that others can open, or the return into Shared of a board that
// was deleted in private, without a word that they may see it.
var ErrVersionPrivate = errors.New("this was written in a Personal area, and everyone who can open the board would see it")

// ErrBoardNotDeleted is a live board where a deleted one was asked for.
var ErrBoardNotDeleted = errors.New("the board isn't deleted")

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
	// PreviewBoardRestore is what a restore of the version would do to the live board; it writes nothing.
	PreviewBoardRestore(ctx context.Context, rc *RequestCtx, uid string, version int64) (BoardRestorePreview, error)
	// RestoreBoardVersion saves a version as the next one of a live board, with the checks of a save. Changed is false when the board already is
	// as that version, whatever ifMatch says. It may be a *VersionUnreadableError, also of the live version, a *ConflictError or ErrVersionPrivate.
	RestoreBoardVersion(ctx context.Context, rc *RequestCtx, uid string, version, ifMatch int64, r BoardRestore) (SaveResult, error)
	// ListDeletedBoards is at most f.Limit deleted boards, the last deleted first, and where the next page starts, nil for the last one.
	ListDeletedBoards(ctx context.Context, rc *RequestCtx, f DeletedBoardFilter) ([]DeletedBoard, *DeletedBoardCursor, error)
	// ReturnBoard brings a deleted board back. One that was deleted in private and is in Shared is ErrVersionPrivate without a word. A live board is ErrBoardNotDeleted, unless coming back was the last that
	// happened to it: then Changed is false.
	ReturnBoard(ctx context.Context, rc *RequestCtx, uid string, r BoardReturn) (BoardReturned, error)
}

// BoardRestore is what goes with a restore: the note of the new version, and that everybody who can open the board may see a version that was
// written in private.
type BoardRestore struct {
	Message     string
	ShowPrivate bool
}

// BoardRestorePreview is what a restore would do. Same: the board already is as the version. Private: others can open the board, and would see what was
// written in private and never was live in Shared. Changes is as in BoardVersionInfo. RulesHidden says that there are rules like Rules that the caller may not read.
type BoardRestorePreview struct {
	Version       int64
	Same, Private bool
	Changes       []byte
	Rules         []RestoredRule
	RulesHidden   bool
}

// RestoredRule is an alert rule whose link to a panel of the board a restore would break or make differ. State is that of the rule now, one of RuleStates; After the
// link's state after the restore, LinkUnlinked or LinkDrifted, and Reason why it is unlinked.
type RestoredRule struct {
	UID, Title, State string
	Panel, PanelTitle string
	After             LinkState
	Reason            string
}

// DeletedBoardFilter asks for deleted boards: with Q in their title, "" for all, after a cursor, nil from the start, at most Limit.
type DeletedBoardFilter struct {
	Q     string
	After *DeletedBoardCursor
	Limit int
}

// DeletedBoardCursor is the last board of a page.
type DeletedBoardCursor struct {
	At time.Time
	ID uuid.UUID
}

// BoardPlace is where a board is: its folder's uid, root or personal at the top of an area, and the titles on the way to it.
type BoardPlace struct {
	Folder   string
	Titles   []string
	Personal bool
}

// DeletedBoard is a deleted board. FolderGone is the way to the folder it was deleted in, when that folder is deleted too; the board is then in the one around it.
// LinkTaken: its uid was given to another board, which is LinkOpens if the caller may see it. DeletedBy is nil when nobody is named.
type DeletedBoard struct {
	UID, Title string
	BoardPlace
	FolderGone []string
	// Private: it is in Shared, but its deletion isn't everybody's. Whoever brings it back shows it to all.
	Private   bool
	LinkTaken bool
	LinkOpens *BoardRef
	DeletedAt time.Time
	DeletedBy *Actor
}

// BoardReturn is what goes with a return: the folder, "" for the one the board is in, and that everybody may see a board that was deleted in private.
type BoardReturn struct {
	Folder      string
	ShowPrivate bool
}

// BoardReturned is a board that came back. Changed is false when it had already.
type BoardReturned struct {
	UID, Title    string
	Version, ETag int64
	BoardPlace
	Changed, LinkTaken bool
}
