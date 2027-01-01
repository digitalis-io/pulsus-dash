package core

import (
	"context"
	"errors"
)

// Bounds of the board folders (#877), each counted in one area (#879): the levels under its root, its
// live folders (the root not counted), and its boards in one read of the tree.
const (
	FolderDepthMax = 5
	FoldersMax     = 500
	TreeBoardsMax  = 2000
	FolderTitleMax = 100
)

// RootFolder is the uid of every organisation's root folder: the parent of the top level.
// It is the area Shared (#879).
const RootFolder = "root"

// PersonalFolder names the caller's own area wherever RootFolder names Shared (#879, IA-029). The
// folder behind it has another uid, which no answer carries and no request can use.
const PersonalFolder = "personal"

// Folder is a board folder. Parent is its parent's uid, at the top level RootFolder or PersonalFolder. ETag tells its title and place
// from any others; the tree leaves it out.
type Folder struct{ UID, Title, Parent, ETag string }

// TreeBoard is a board's place in the tree. Folder is RootFolder or PersonalFolder at the top level.
type TreeBoard struct{ UID, Title, Folder string }

// BoardTree is every live folder the caller may see but the roots, and at most TreeBoardsMax live
// boards of each area, both by title (ignoring case), then uid. A row whose folder is deleted is at the
// top level of its area; none is dropped. Truncated reports that boards were left out. Private is
// whether a personal board is kept from other people: while sign-in is on (#60). Without it everyone is the one local
// principal, so everyone sees the same Personal area.
type BoardTree struct {
	Folders   []Folder
	Boards    []TreeBoard
	Truncated bool
	Private   bool
}

// FolderChange is a rename, a move, or both; nil leaves the member as it is. Confirm lets a move to
// Personal go ahead that would otherwise be a *MoveConfirmError. Shares lets one to Shared go ahead that would otherwise
// be a *MoveShareError: the number of boards the caller agreed to show to everybody.
type FolderChange struct {
	Title, Parent *string
	Confirm       bool
	Shares        *int64
	// IfMatch is the folder's ETag as the caller knows it, "" for any (*FolderConflictError).
	IfMatch string
}

// FolderDelete is the conditions of a delete: IfMatch as in FolderChange, IfEmpty refuses it with ErrFolderNotEmpty when a live board,
// folder or alert rule is in the folder.
type FolderDelete struct {
	IfMatch string
	IfEmpty bool
}

// FolderConflictError is a folder that isn't as IfMatch says. Current is what it is.
type FolderConflictError struct{ Current Folder }

func (e *FolderConflictError) Error() string { return "folder changed since it was read" }

// ErrFolderNotEmpty says no more than that: what is in the folder may be something the caller can't see.
var ErrFolderNotEmpty = errors.New("folder is not empty")

// BoardMove is where a board goes. Confirm and Shares are as in FolderChange.
type BoardMove struct {
	Folder  string
	Confirm bool
	Shares  *int64
}

// RuleCount is alert rules a move is about: how many the caller may read, and whether there are others.
type RuleCount struct {
	Count  int64
	Hidden bool
}

// MoveConfirmError is a move from Shared to Personal that takes something from others and wasn't
// confirmed (#879); nothing was written. Boards is the live boards that would move, Links the rules
// that would lose a link to one of them, Filed the rules filed in the moved folders.
type MoveConfirmError struct {
	Boards       int64
	Links, Filed RuleCount
}

func (e *MoveConfirmError) Error() string { return "the move needs to be confirmed" }

// MoveShareError is a move from a private Personal area to Shared whose Shares was missing or another number (IA-029);
// nothing was written. Boards is the live boards that everybody would see.
type MoveShareError struct{ Boards int64 }

func (e *MoveShareError) Error() string {
	return "the move shows boards to everyone and needs their number"
}

// FolderDeleted says where a deleted folder's live contents went, and how many.
type FolderDeleted struct {
	Parent          string
	Boards, Folders int64
}

// AreaShared is a Personal area that became a folder in Shared (#60 part E): its uid and title, and its live boards. Folder is ""
// when there was none.
type AreaShared struct {
	Folder, Title string
	Boards        int64
	// Queries is the saved queries that became Shared with it, on the day sign-in is turned on. They are in no folder.
	Queries int64
}

// Message keys of the folder refusals.
const (
	FolderTitleRequired   = "folders.title.required"
	FolderTitleTooLong    = "folders.title.tooLong"
	FolderTitleInvalid    = "folders.title.invalid"
	FolderTitleTaken      = "folders.title.taken"
	FolderParentUnknown   = "folders.parent.unknown"
	FolderParentSubtree   = "folders.parent.ownSubtree"
	FolderParentTooDeep   = "folders.parent.tooDeep"
	FolderChangeRequired  = "folders.change.required"
	FolderTooMany         = "folders.tooMany"
	FolderMoveTooLarge    = "folders.move.tooLarge"
	FolderIsRoot          = "folders.root"
	FolderDeleteNameTaken = "folders.delete.nameTaken"
	FolderUIDReserved     = "folders.uid.reserved"
	BoardFolderUnknown    = "boards.folder.unknown"
	// BoardFolderArea is a folder of the other area for a board that comes back: only a move changes the area.
	BoardFolderArea = "boards.folder.area"
)

// ErrFolderManaged is returned for a change of a folder that is managed from its source (T11-019).
var ErrFolderManaged = errors.New("folder is managed from its source")

// ErrFolderNotFound is returned when a folder does not exist, is deleted, or belongs to another
// organisation. It is an ErrNotFound.
var ErrFolderNotFound = folderNotFound{}

type folderNotFound struct{}

func (folderNotFound) Error() string        { return "folder not found" }
func (folderNotFound) Is(target error) bool { return target == ErrNotFound }

// FolderError is a refused folder change: the request field it is about ("" for the whole request),
// its message key, for FolderDeleteNameTaken the title that clashes, and for FolderTitleTaken the uid of the folder that has it.
type FolderError struct{ Pointer, Key, Title, UID string }

func (e *FolderError) Error() string { return "folder refused: " + e.Key }

// Folders is the folder half of the boards service (internal/boards). Every write runs in one
// organisation-bound transaction and appends its audit events in it (T11-006, T11-017). A refusal
// is a *FolderError, a *MoveConfirmError, a *MoveShareError, ErrFolderManaged or ErrNotFound, and writes nothing. A folder
// or board in another person's Personal area is one that doesn't exist (IA-029).
type Folders interface {
	Tree(ctx context.Context, rc *RequestCtx) (BoardTree, error)
	// GetFolder returns a live folder; the areas themselves are none.
	GetFolder(ctx context.Context, rc *RequestCtx, uid string) (Folder, error)
	CreateFolder(ctx context.Context, rc *RequestCtx, title, parent string) (Folder, error)
	// CreateFolderAs is CreateFolder under the caller's uid, "" for one the service makes; or a *UIDTakenError.
	CreateFolderAs(ctx context.Context, rc *RequestCtx, title, parent, uid string) (Folder, error)
	UpdateFolder(ctx context.Context, rc *RequestCtx, uid string, c FolderChange) (Folder, error)
	// DeleteFolder deletes the folder and moves its boards and folders to its parent.
	DeleteFolder(ctx context.Context, rc *RequestCtx, uid string, d FolderDelete) (FolderDeleted, error)
	// MoveBoard moves a board; its version, ETag and link stay.
	MoveBoard(ctx context.Context, rc *RequestCtx, uid string, m BoardMove) error
	// CreateBoardIn is CreateBoard in a folder.
	CreateBoardIn(ctx context.Context, rc *RequestCtx, spec []byte, folder string) (Board, error)
	// CreateBoardAs is CreateBoardIn under the caller's uid; or a *UIDTakenError. The uid of a deleted board is free: the new
	// one has nothing of it but a later ETag.
	CreateBoardAs(ctx context.Context, rc *RequestCtx, spec []byte, folder, uid string) (Board, error)
}
