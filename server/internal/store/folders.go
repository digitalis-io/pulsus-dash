package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// FolderRow is a live folder as a folder write reads it. Parent is uuid.Nil when null. Fold is the
// title as the unique index compares it, and Same whether it equals the title asked about.
type FolderRow struct {
	ID, Parent             uuid.UUID
	UID, Title, Path, Fold string
	Managed                bool
	Same                   bool
}

// NewFolder is a folder to insert.
type NewFolder struct {
	ID, Parent       uuid.UUID
	UID, Title, Path string
}

// folderErr wraps a failed folder statement, nil for none.
func folderErr(op string, err error) error {
	if err != nil {
		return fmt.Errorf("store: %s: %w", op, err)
	}
	return nil
}

// LockFolderTree makes the root folder when it is missing and holds it until COMMIT, so that the
// organisation's folder writes run one after another. A lock wait of this transaction past 5 s
// fails from here on.
func (t *OrgTx) LockFolderTree(ctx context.Context) error {
	if err := t.FolderLockTimeout(ctx); err != nil {
		return err
	}
	if _, err := t.EnsureRootFolder(ctx); err != nil {
		return err
	}
	_, err := t.q.LockFolderTree(ctx, pgUUID(t.org))
	return folderErr("lock folder tree", err)
}

// FolderLockTimeout sets this transaction's lock timeout to 5 s.
func (t *OrgTx) FolderLockTimeout(ctx context.Context) error {
	return folderErr("folder lock timeout", t.q.SetFolderLockTimeout(ctx))
}

// FoldersForWrite reads every live folder, the root included, by title; the caller holds the tree
// lock. title is what Same compares with.
func (t *OrgTx) FoldersForWrite(ctx context.Context, title string) ([]FolderRow, error) {
	rows, err := t.q.FoldersForWrite(ctx, dbgen.FoldersForWriteParams{OrgID: pgUUID(t.org), Title: title})
	if err != nil {
		return nil, folderErr("folders", err)
	}
	out := make([]FolderRow, 0, len(rows))
	for _, r := range rows {
		f := FolderRow{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Title: r.Title, Path: r.Path, Fold: r.Fold, Managed: r.ManagedBy != "", Same: r.Same}
		if r.ParentID.Valid {
			f.Parent = uuid.UUID(r.ParentID.Bytes)
		}
		out = append(out, f)
	}
	return out, nil
}

// InsertFolder inserts f; false, writing nothing, when its uid is taken.
func (t *OrgTx) InsertFolder(ctx context.Context, f NewFolder) (bool, error) {
	n, err := t.q.InsertFolder(ctx, dbgen.InsertFolderParams{OrgID: pgUUID(t.org), ID: pgUUID(f.ID), Uid: f.UID, Title: f.Title,
		ParentID: pgUUID(f.Parent), Path: f.Path})
	return n == 1, folderErr("insert folder", err)
}

// SetFolder sets a folder's title and parent.
func (t *OrgTx) SetFolder(ctx context.Context, id uuid.UUID, title string, parent uuid.UUID) error {
	return folderErr("set folder", t.q.SetFolder(ctx, dbgen.SetFolderParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Title: title, ParentID: pgUUID(parent)}))
}

// MoveFolderPaths rewrites the paths at and below from, so that they start with to.
func (t *OrgTx) MoveFolderPaths(ctx context.Context, from, to string) error {
	return t.moveFolderPaths(ctx, from, to, uuid.Nil)
}

func (t *OrgTx) moveFolderPaths(ctx context.Context, from, to string, but uuid.UUID) error {
	return folderErr("move folder paths", t.q.MoveFolderPaths(ctx, dbgen.MoveFolderPathsParams{OrgID: pgUUID(t.org), OldPath: from, NewPath: to, ButID: pgUUID(but)}))
}

// EmptyAndDeleteFolder soft-deletes a folder and then moves its folders and boards, deleted ones
// too, to parent, whose path is parentPath. It returns the uids of the live boards moved. The
// folder goes first: a child of its own name takes its place.
func (t *OrgTx) EmptyAndDeleteFolder(ctx context.Context, f FolderRow, parent uuid.UUID, parentPath string) ([]string, error) {
	if err := t.q.DeleteFolder(ctx, dbgen.DeleteFolderParams{OrgID: pgUUID(t.org), ID: pgUUID(f.ID)}); err != nil {
		return nil, folderErr("delete folder", err)
	}
	if err := t.q.ReparentFolders(ctx, dbgen.ReparentFoldersParams{OrgID: pgUUID(t.org), OldParent: pgUUID(f.ID), NewParent: pgUUID(parent)}); err != nil {
		return nil, folderErr("reparent folders", err)
	}
	if err := t.moveFolderPaths(ctx, f.Path, parentPath, f.ID); err != nil {
		return nil, err
	}
	rows, err := t.q.ReparentBoards(ctx, dbgen.ReparentBoardsParams{OrgID: pgUUID(t.org), OldFolder: pgUUID(f.ID), NewFolder: pgUUID(parent)})
	if err != nil {
		return nil, folderErr("reparent boards", err)
	}
	live := []string{}
	for _, r := range rows {
		if r.Live {
			live = append(live, r.Uid)
		}
	}
	return live, nil
}

// ShareFolder is the id of a live folder that is not the root, held FOR SHARE until COMMIT, so that
// a delete of it waits; or core.ErrNotFound.
func (t *OrgTx) ShareFolder(ctx context.Context, uid string) (uuid.UUID, error) {
	id, err := t.q.ShareFolder(ctx, dbgen.ShareFolderParams{OrgID: pgUUID(t.org), Uid: uid})
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.UUID{}, core.ErrNotFound
	}
	return uuid.UUID(id.Bytes), folderErr("share folder", err)
}

// BoardFolder is the id and uid of the folder a board is in.
func (t *OrgTx) BoardFolder(ctx context.Context, board uuid.UUID) (uuid.UUID, string, error) {
	r, err := t.q.BoardFolder(ctx, dbgen.BoardFolderParams{OrgID: pgUUID(t.org), ID: pgUUID(board)})
	return uuid.UUID(r.FolderID.Bytes), r.Uid, folderErr("board folder", err)
}

// SetBoardFolder puts a board into a folder; neither its version nor its ETag changes.
func (t *OrgTx) SetBoardFolder(ctx context.Context, board, folder uuid.UUID) error {
	return folderErr("set board folder", t.q.SetBoardFolder(ctx, dbgen.SetBoardFolderParams{OrgID: pgUUID(t.org), ID: pgUUID(board), FolderID: pgUUID(folder)}))
}

// BoardTree reads the organisation's live folders and at most core.TreeBoardsMax live boards. Run it
// in a snapshot (TxOptions.Snapshot), so that both come from one moment.
func (t *OrgTx) BoardTree(ctx context.Context) (core.BoardTree, error) {
	out := core.BoardTree{Folders: []core.Folder{}, Boards: []core.TreeBoard{}}
	fs, err := t.q.TreeFolders(ctx, pgUUID(t.org))
	if err != nil {
		return out, folderErr("tree folders", err)
	}
	for _, f := range fs {
		out.Folders = append(out.Folders, core.Folder{UID: f.Uid, Title: f.Title, Parent: f.Parent})
	}
	bs, err := t.q.TreeBoards(ctx, dbgen.TreeBoardsParams{OrgID: pgUUID(t.org), N: core.TreeBoardsMax + 1})
	if err != nil {
		return out, folderErr("tree boards", err)
	}
	if out.Truncated = len(bs) > core.TreeBoardsMax; out.Truncated {
		bs = bs[:core.TreeBoardsMax]
	}
	for _, b := range bs {
		out.Boards = append(out.Boards, core.TreeBoard{UID: b.Uid, Title: b.Title, Folder: b.Folder})
	}
	return out, nil
}
