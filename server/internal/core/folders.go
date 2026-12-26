package core

import (
	"context"
	"errors"
)

// Bounds of the board folders (#877): the levels under the root, the live folders of an
// organisation (the root not counted), and the boards one read of the tree answers.
const (
	FolderDepthMax = 5
	FoldersMax     = 500
	TreeBoardsMax  = 2000
	FolderTitleMax = 100
)

// RootFolder is the uid of every organisation's root folder: the parent of the top level.
const RootFolder = "root"

// Folder is a board folder. Parent is its parent's uid, RootFolder at the top level.
type Folder struct{ UID, Title, Parent string }

// TreeBoard is a board's place in the tree. Folder is RootFolder at the top level.
type TreeBoard struct{ UID, Title, Folder string }

// BoardTree is every live folder but the root, and at most TreeBoardsMax live boards, both by
// title (ignoring case), then uid. A row whose folder is missing or deleted is at the top level;
// none is dropped. Truncated reports that boards were left out.
type BoardTree struct {
	Folders   []Folder
	Boards    []TreeBoard
	Truncated bool
}

// FolderChange is a rename, a move, or both; nil leaves the member as it is.
type FolderChange struct{ Title, Parent *string }

// FolderDeleted says where a deleted folder's live contents went, and how many.
type FolderDeleted struct {
	Parent          string
	Boards, Folders int64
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
	FolderIsRoot          = "folders.root"
	FolderDeleteNameTaken = "folders.delete.nameTaken"
	BoardFolderUnknown    = "boards.folder.unknown"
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
// its message key, and for FolderDeleteNameTaken the title that clashes.
type FolderError struct{ Pointer, Key, Title string }

func (e *FolderError) Error() string { return "folder refused: " + e.Key }

// Folders is the folder half of the boards service (internal/boards). Every write runs in one
// organisation-bound transaction and appends its audit events in it (T11-006, T11-017). A refusal
// is a *FolderError, ErrFolderManaged or ErrNotFound, and writes nothing.
type Folders interface {
	Tree(ctx context.Context, rc *RequestCtx) (BoardTree, error)
	CreateFolder(ctx context.Context, rc *RequestCtx, title, parent string) (Folder, error)
	UpdateFolder(ctx context.Context, rc *RequestCtx, uid string, c FolderChange) (Folder, error)
	// DeleteFolder deletes the folder and moves its boards and folders to its parent.
	DeleteFolder(ctx context.Context, rc *RequestCtx, uid string) (FolderDeleted, error)
	// MoveBoard moves a board; its version, ETag and link stay.
	MoveBoard(ctx context.Context, rc *RequestCtx, uid, folder string) error
	// CreateBoardIn is CreateBoard in a folder.
	CreateBoardIn(ctx context.Context, rc *RequestCtx, spec []byte, folder string) (Board, error)
}
