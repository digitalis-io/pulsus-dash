package store

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// FolderRow is a live folder as a folder write reads it. Parent is uuid.Nil when null. Fold is the
// title as the unique index compares it, and Same whether it equals the title asked about. Personal is a
// folder of the viewer's own area; the root of that area has the UID core.PersonalFolder, so no caller can
// give its real one away.
type FolderRow struct {
	ID, Parent             uuid.UUID
	UID, Title, Path, Fold string
	Managed                bool
	Same                   bool
	Personal               bool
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

// FoldersForWrite reads every live folder the viewer may see, the roots included, by title; the caller
// holds the tree lock. title is what Same compares with.
func (t *OrgTx) FoldersForWrite(ctx context.Context, viewer uuid.UUID, title string) ([]FolderRow, error) {
	rows, err := t.q.FoldersForWrite(ctx, dbgen.FoldersForWriteParams{OrgID: pgUUID(t.org), Title: title, Viewer: pgUUID(viewer)})
	if err != nil {
		return nil, folderErr("folders", err)
	}
	out := make([]FolderRow, 0, len(rows))
	for _, r := range rows {
		f := FolderRow{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Title: r.Title, Path: r.Path, Fold: r.Fold, Managed: r.ManagedBy != "", Same: r.Same, Personal: r.Personal}
		if r.ParentID.Valid {
			f.Parent = uuid.UUID(r.ParentID.Bytes)
		} else if r.Personal {
			f.UID = core.PersonalFolder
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

// DeletedFolder is a deleted folder that still has its uid.
type DeletedFolder struct {
	ID       uuid.UUID
	Path     string
	Personal bool
}

// DeletedFolder is the deleted folder with the uid, or core.ErrNotFound when there is none that the viewer may see. The caller holds
// the tree lock.
func (t *OrgTx) DeletedFolder(ctx context.Context, viewer uuid.UUID, uid string) (DeletedFolder, error) {
	r, err := t.q.DeletedFolder(ctx, dbgen.DeletedFolderParams{OrgID: pgUUID(t.org), Uid: uid, Viewer: pgUUID(viewer)})
	if err != nil {
		return DeletedFolder{}, notFound("deleted folder", err)
	}
	return DeletedFolder{ID: uuid.UUID(r.ID.Bytes), Path: r.Path, Personal: r.Personal}, nil
}

// FreeFolderUID gives a deleted folder another uid, in the paths at and below it too: the uid is then free, and so is its path.
func (t *OrgTx) FreeFolderUID(ctx context.Context, f DeletedFolder, uid, newUID string) error {
	if err := t.q.SetFolderUID(ctx, dbgen.SetFolderUIDParams{OrgID: pgUUID(t.org), ID: pgUUID(f.ID), Uid: newUID}); err != nil {
		return folderErr("free folder uid", err)
	}
	return t.MoveFolderPaths(ctx, f.Path, strings.TrimSuffix(f.Path, uid+"/")+newUID+"/")
}

// FolderInUse holds the folder's row until COMMIT, so that nothing comes into it, and says whether a live board or alert rule is in it.
func (t *OrgTx) FolderInUse(ctx context.Context, id uuid.UUID) (bool, error) {
	if err := t.q.HoldFolder(ctx, dbgen.HoldFolderParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return false, folderErr("hold folder", err)
	}
	used, err := t.q.FolderInUse(ctx, dbgen.FolderInUseParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	return used, folderErr("folder in use", err)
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
// too, to parent, whose path is parentPath. It returns the live boards moved. The
// folder goes first: a child of its own name takes its place.
func (t *OrgTx) EmptyAndDeleteFolder(ctx context.Context, f FolderRow, parent uuid.UUID, parentPath string) ([]MovedBoard, error) {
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
	live := []MovedBoard{}
	for _, r := range rows {
		if r.Live {
			live = append(live, MovedBoard{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Folder: f.ID, Live: true})
		}
	}
	return live, nil
}

// ShareFolder is the id of a live folder the viewer may see and that is no root, held FOR SHARE until
// COMMIT, so that a delete or move of it waits, and whether it is personal; or core.ErrNotFound, also when the folder went to the
// other area while this waited: what was meant for Personal doesn't land in Shared.
func (t *OrgTx) ShareFolder(ctx context.Context, viewer uuid.UUID, uid string) (uuid.UUID, bool, error) {
	before, err := t.q.FolderIsPersonal(ctx, dbgen.FolderIsPersonalParams{OrgID: pgUUID(t.org), Uid: uid, Viewer: pgUUID(viewer)})
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.UUID{}, false, core.ErrNotFound
	}
	if err != nil {
		return uuid.UUID{}, false, folderErr("folder's area", err)
	}
	r, err := t.q.ShareFolder(ctx, dbgen.ShareFolderParams{OrgID: pgUUID(t.org), Uid: uid, Viewer: pgUUID(viewer)})
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.UUID{}, false, core.ErrNotFound
	}
	if err == nil && r.Personal != before {
		return uuid.UUID{}, false, core.ErrNotFound
	}
	return uuid.UUID(r.ID.Bytes), r.Personal, folderErr("share folder", err)
}

// HoldPersonalRoot is EnsurePersonalRoot for a board write: the root is held FOR SHARE until COMMIT, so that the whole area isn't
// shared before the board is in it, which would forget that the board was private. A root that was shared meanwhile is made anew.
func (t *OrgTx) HoldPersonalRoot(ctx context.Context, viewer uuid.UUID, newUID func() (string, error)) (uuid.UUID, error) {
	for range personalRootAttempts {
		if _, err := t.EnsurePersonalRoot(ctx, viewer, newUID); err != nil {
			return uuid.UUID{}, err
		}
		id, err := t.q.HoldPersonalRoot(ctx, dbgen.HoldPersonalRootParams{OrgID: pgUUID(t.org), Viewer: pgUUID(viewer)})
		if !errors.Is(err, pgx.ErrNoRows) {
			return uuid.UUID(id.Bytes), folderErr("hold personal root", err)
		}
	}
	return uuid.UUID{}, folderErr("hold personal root", pgx.ErrNoRows)
}

// personalRootAttempts bounds EnsurePersonalRoot when a new uid is taken.
const personalRootAttempts = 5

// EnsurePersonalRoot makes the root of the viewer's Personal area unless it exists and returns its id.
// newUID gives its uid, which must tell nothing. Of two first writes at once, one waits and finds the
// other's.
//
// The local principal's is made under the tree lock, and only while sign-in is off (core.ErrSignInOn): what turns it on
// shares that area under the same lock, and none may appear after it.
func (t *OrgTx) EnsurePersonalRoot(ctx context.Context, viewer uuid.UUID, newUID func() (string, error)) (uuid.UUID, error) {
	if viewer == core.LocalPrincipalID {
		got, err := t.q.PersonalRootID(ctx, dbgen.PersonalRootIDParams{OrgID: pgUUID(t.org), Viewer: pgUUID(viewer)})
		if err == nil {
			return uuid.UUID(got.Bytes), nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return uuid.UUID{}, folderErr("personal root", err)
		}
		if err := t.LockFolderTree(ctx); err != nil {
			return uuid.UUID{}, err
		}
		if on, err := t.SignInOn(ctx); err != nil {
			return uuid.UUID{}, err
		} else if on {
			return uuid.UUID{}, folderErr("personal root", core.ErrSignInOn)
		}
	}
	for range personalRootAttempts {
		got, err := t.q.PersonalRootID(ctx, dbgen.PersonalRootIDParams{OrgID: pgUUID(t.org), Viewer: pgUUID(viewer)})
		if err == nil {
			return uuid.UUID(got.Bytes), nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return uuid.UUID{}, folderErr("personal root", err)
		}
		id, err := core.NewID()
		if err != nil {
			return uuid.UUID{}, folderErr("new folder id", err)
		}
		uid, err := newUID()
		if err != nil {
			return uuid.UUID{}, err
		}
		if err := t.q.EnsurePersonalRoot(ctx, dbgen.EnsurePersonalRootParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Uid: uid, Owner: pgUUID(viewer)}); err != nil {
			return uuid.UUID{}, folderErr("ensure personal root", err)
		}
	}
	got, err := t.q.PersonalRootID(ctx, dbgen.PersonalRootIDParams{OrgID: pgUUID(t.org), Viewer: pgUUID(viewer)})
	return uuid.UUID(got.Bytes), folderErr("personal root", err)
}

// SetBoardFolder puts a board into a folder; neither its version nor its ETag changes.
func (t *OrgTx) SetBoardFolder(ctx context.Context, board, folder uuid.UUID) error {
	return folderErr("set board folder", t.q.SetBoardFolder(ctx, dbgen.SetBoardFolderParams{OrgID: pgUUID(t.org), ID: pgUUID(board), FolderID: pgUUID(folder)}))
}

// MovedBoard is a board that moved with its folder, or that left Folder.
type MovedBoard struct {
	ID, Folder uuid.UUID
	UID        string
	Live       bool
}

// SubtreeFolders is the ids of the folders at and below a path, deleted ones too.
func (t *OrgTx) SubtreeFolders(ctx context.Context, path string) ([]uuid.UUID, error) {
	rows, err := t.q.SubtreeFolders(ctx, dbgen.SubtreeFoldersParams{OrgID: pgUUID(t.org), Path: path})
	if err != nil {
		return nil, folderErr("subtree folders", err)
	}
	out := make([]uuid.UUID, 0, len(rows))
	for _, r := range rows {
		out = append(out, uuid.UUID(r.Bytes))
	}
	return out, nil
}

// RulesForMove locks the rules filed in the folders, deleted ones too, by uid (FOR NO KEY UPDATE).
func (t *OrgTx) RulesForMove(ctx context.Context, folders []uuid.UUID) ([]core.RuleAuthzRef, error) {
	rows, err := t.q.RulesForMove(ctx, dbgen.RulesForMoveParams{OrgID: pgUUID(t.org), Folders: pgUUIDs(folders)})
	if err != nil {
		return nil, folderErr("rules for move", err)
	}
	out := make([]core.RuleAuthzRef, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.RuleAuthzRef{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, OwnerTeam: r.OwnerTeam, Deleted: r.Deleted})
	}
	return out, nil
}

// RefileRules puts rules into a folder; nothing else of them changes.
func (t *OrgTx) RefileRules(ctx context.Context, rules []uuid.UUID, folder uuid.UUID) error {
	return folderErr("refile rules", t.q.RefileRules(ctx, dbgen.RefileRulesParams{OrgID: pgUUID(t.org), Ids: pgUUIDs(rules), Folder: pgUUID(folder)}))
}

// BoardsForMove locks the boards in the folders, deleted ones too, by uid (FOR UPDATE).
func (t *OrgTx) BoardsForMove(ctx context.Context, folders []uuid.UUID) ([]MovedBoard, error) {
	rows, err := t.q.BoardsForMove(ctx, dbgen.BoardsForMoveParams{OrgID: pgUUID(t.org), Folders: pgUUIDs(folders)})
	if err != nil {
		return nil, folderErr("boards for move", err)
	}
	out := make([]MovedBoard, 0, len(rows))
	for _, r := range rows {
		out = append(out, MovedBoard{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Folder: uuid.UUID(r.FolderID.Bytes), Live: r.Live})
	}
	return out, nil
}

// ShareBoards records the heads of boards just moved to Shared as their first shared versions.
func (t *OrgTx) ShareBoards(ctx context.Context, boards []uuid.UUID) error {
	return folderErr("share boards", t.q.ShareBoards(ctx, dbgen.ShareBoardsParams{OrgID: pgUUID(t.org), Ids: pgUUIDs(boards)}))
}

// LinkedRules is the live rules with a link that holds to one of the boards. The caller holds the boards'
// link locks.
func (t *OrgTx) LinkedRules(ctx context.Context, boards []string) ([]core.RuleAuthzRef, error) {
	rows, err := t.q.LinkedRules(ctx, dbgen.LinkedRulesParams{OrgID: pgUUID(t.org), Boards: boards})
	if err != nil {
		return nil, folderErr("linked rules", err)
	}
	out := make([]core.RuleAuthzRef, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.RuleAuthzRef{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, OwnerTeam: r.OwnerTeam})
	}
	return out, nil
}

// LinkedBoards is those of the boards that have a link row. The caller holds their link locks.
func (t *OrgTx) LinkedBoards(ctx context.Context, boards []string) ([]string, error) {
	out, err := t.q.LinkedBoards(ctx, dbgen.LinkedBoardsParams{OrgID: pgUUID(t.org), Boards: boards})
	return out, folderErr("linked boards", err)
}

// BoardTree reads the live folders the viewer may see and at most core.TreeBoardsMax live boards of each
// area. Run it in a snapshot (TxOptions.Snapshot), so that both come from one moment.
func (t *OrgTx) BoardTree(ctx context.Context, viewer uuid.UUID) (core.BoardTree, error) {
	out := core.BoardTree{Folders: []core.Folder{}, Boards: []core.TreeBoard{}}
	fs, err := t.q.TreeFolders(ctx, dbgen.TreeFoldersParams{OrgID: pgUUID(t.org), Viewer: pgUUID(viewer)})
	if err != nil {
		return out, folderErr("tree folders", err)
	}
	for _, f := range fs {
		out.Folders = append(out.Folders, core.Folder{UID: f.Uid, Title: f.Title, Parent: f.Parent})
	}
	bs, err := t.q.TreeBoards(ctx, dbgen.TreeBoardsParams{OrgID: pgUUID(t.org), Viewer: pgUUID(viewer), N: core.TreeBoardsMax + 1})
	if err != nil {
		return out, folderErr("tree boards", err)
	}
	// The rows are by title, so the last one of an area is the one past its cut.
	n := map[bool]int{}
	for _, b := range bs {
		if n[b.Personal]++; n[b.Personal] > core.TreeBoardsMax {
			out.Truncated = true
			continue
		}
		out.Boards = append(out.Boards, core.TreeBoard{UID: b.Uid, Title: b.Title, Folder: b.Folder})
	}
	return out, nil
}

// SharedArea is a Personal area that has become an ordinary folder in Shared.
type SharedArea struct {
	ID          uuid.UUID
	Path, Title string
}

// ShareLocalArea turns the local principal's Personal area into the shared folder title, with a number after it when that is
// taken; false when there is none. The owner's connection only; the caller holds the tree lock.
func (t *OrgTx) ShareLocalArea(ctx context.Context, title string) (SharedArea, bool, error) {
	return t.shareArea(ctx, "SELECT id, path, title FROM public.pulsus_share_area($1, $2)", core.LocalPrincipalID, title)
}

// ShareLeaverArea is ShareLocalArea for a disabled user; false for anybody else, too.
func (t *OrgTx) ShareLeaverArea(ctx context.Context, user uuid.UUID, title string) (SharedArea, bool, error) {
	return t.shareArea(ctx, "SELECT id, path, title FROM public.leaver_share_area($1, $2)", user, title)
}

func (t *OrgTx) shareArea(ctx context.Context, sql string, owner uuid.UUID, title string) (SharedArea, bool, error) {
	var a SharedArea
	err := t.tx.QueryRow(ctx, sql, owner, title).Scan(&a.ID, &a.Path, &a.Title)
	if errors.Is(err, pgx.ErrNoRows) {
		return a, false, nil
	}
	return a, err == nil, folderErr("share area", err)
}

// DeleteLeaverArea deletes what is in a disabled user's Personal area and returns how many boards that were; false for
// anybody else. The caller holds the tree lock.
func (t *OrgTx) DeleteLeaverArea(ctx context.Context, user uuid.UUID) (int64, bool, error) {
	var n *int64
	if err := t.tx.QueryRow(ctx, "SELECT public.leaver_delete_area($1)", user).Scan(&n); err != nil || n == nil {
		return 0, false, folderErr("delete area", err)
	}
	return *n, true, nil
}
