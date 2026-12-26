package boards

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The folder half of the service (#877, IA-006, SRF-026). Every folder write holds the organisation's
// tree lock, so its checks (names, depth, cycles, the limit) read rows no other write can change. A
// board write into a folder holds that folder FOR SHARE instead, which a delete of it waits for. Lock
// order: root, folder, board row, audit chain.

var _ core.Folders = (*Service)(nil)

func refuse(pointer, key string) error { return &core.FolderError{Pointer: pointer, Key: key} }

// folderTitle trims a title and checks it: 1 to 100 code points, no control character.
func folderTitle(s string) (string, error) {
	s = strings.TrimSpace(s)
	switch {
	case s == "":
		return "", refuse("/title", core.FolderTitleRequired)
	case utf8.RuneCountInString(s) > core.FolderTitleMax:
		return "", refuse("/title", core.FolderTitleTooLong)
	case !utf8.ValidString(s) || strings.ContainsFunc(s, unicode.IsControl):
		return "", refuse("/title", core.FolderTitleInvalid)
	}
	return s, nil
}

// folderTree is the live folders under the tree lock. Deleted folders are in none of its answers.
type folderTree struct {
	root     store.FolderRow
	byUID    map[string]store.FolderRow
	byID     map[uuid.UUID]store.FolderRow
	children map[uuid.UUID][]store.FolderRow
}

// lockTree takes the tree lock and reads the tree. title is what the rows' Same compares with.
func lockTree(ctx context.Context, tx *store.OrgTx, title string) (*folderTree, error) {
	if err := tx.LockFolderTree(ctx); err != nil {
		return nil, err
	}
	rows, err := tx.FoldersForWrite(ctx, title)
	if err != nil {
		return nil, err
	}
	t := &folderTree{byUID: map[string]store.FolderRow{}, byID: map[uuid.UUID]store.FolderRow{}, children: map[uuid.UUID][]store.FolderRow{}}
	for _, r := range rows {
		t.byUID[r.UID], t.byID[r.ID] = r, r
		if r.UID == core.RootFolder {
			t.root = r
		}
	}
	for _, r := range rows {
		if r.UID != core.RootFolder {
			p := t.parent(r)
			t.children[p.ID] = append(t.children[p.ID], r)
		}
	}
	return t, nil
}

// parent is f's parent, the root when it has none that is live.
func (t *folderTree) parent(f store.FolderRow) store.FolderRow {
	if p, ok := t.byID[f.Parent]; ok {
		return p
	}
	return t.root
}

// depth is the levels from the root down to f: 0 for the root.
func (t *folderTree) depth(f store.FolderRow) int {
	n := 0
	for ; f.ID != t.root.ID && n <= len(t.byID); f = t.parent(f) {
		n++
	}
	return n
}

// height is the levels of f and all below it: 1 for a folder without folders. Ask it only after holds
// refused a cycle.
func (t *folderTree) height(f store.FolderRow) int {
	n := 0
	for _, c := range t.children[f.ID] {
		n = max(n, t.height(c))
	}
	return n + 1
}

// holds reports whether d is f or lies below it.
func (t *folderTree) holds(f, d store.FolderRow) bool {
	for n := 0; n <= len(t.byID); n++ {
		if d.ID == f.ID {
			return true
		}
		if d.ID == t.root.ID {
			return false
		}
		d = t.parent(d)
	}
	return true
}

// own is the folder a change is about, unless it is managed from its source.
func (t *folderTree) own(uid string) (store.FolderRow, error) {
	f, ok := t.byUID[uid]
	switch {
	case !ok:
		return f, core.ErrFolderNotFound
	case f.Managed:
		return f, core.ErrFolderManaged
	}
	return f, nil
}

// clash reports whether same holds for a folder in parent, those with an id in but left out.
func (t *folderTree) clash(parent uuid.UUID, same func(store.FolderRow) bool, but uuid.UUID) bool {
	for _, c := range t.children[parent] {
		if c.ID != but && same(c) {
			return true
		}
	}
	return false
}

// asked is the clash with the title the tree was read with; sameAs with the title of f.
func asked(c store.FolderRow) bool { return c.Same }
func sameAs(f store.FolderRow) func(store.FolderRow) bool {
	return func(c store.FolderRow) bool { return c.Fold == f.Fold }
}

// change appends the audit event of a folder change; ops is its RFC 6902 patch.
func (s *Service) change(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, kind, action, uid string, ops ...map[string]any) error {
	diff, err := spec.Canonical(ops)
	if err != nil {
		return err
	}
	ev, err := s.event(rc, action, uid, diff)
	if err != nil {
		return err
	}
	ev.ResourceKind = kind
	_, err = tx.AppendAudit(ctx, ev)
	return err
}

// replaced is the patch of one changed member: a test of its old value, then the new one.
func replaced(path, from, to string) []map[string]any {
	return []map[string]any{{"op": "test", "path": path, "value": from}, {"op": "replace", "path": path, "value": to}}
}

// Tree returns the organisation's folders and boards, both from one moment.
func (s *Service) Tree(ctx context.Context, rc *core.RequestCtx) (core.BoardTree, error) {
	var out core.BoardTree
	err := s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, err = tx.BoardTree(ctx)
		return err
	})
	return out, err
}

// CreateFolder creates a folder in parent, with a folder.create audit event.
func (s *Service) CreateFolder(ctx context.Context, rc *core.RequestCtx, title, parent string) (core.Folder, error) {
	title, err := folderTitle(title)
	if err != nil {
		return core.Folder{}, err
	}
	out := core.Folder{Title: title, Parent: parent}
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		t, err := lockTree(ctx, tx, title)
		if err != nil {
			return err
		}
		p, ok := t.byUID[parent]
		switch {
		case !ok:
			return refuse("/parent", core.FolderParentUnknown)
		case t.depth(p) >= core.FolderDepthMax:
			return refuse("/parent", core.FolderParentTooDeep)
		case t.clash(p.ID, asked, uuid.Nil):
			return refuse("/title", core.FolderTitleTaken)
		case len(t.byID)-1 >= core.FoldersMax:
			return refuse("", core.FolderTooMany)
		}
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("boards: new folder id: %w", err)
		}
		for range uidAttempts {
			uid, err := s.newUID()
			if err != nil {
				return err
			}
			ok, err := tx.InsertFolder(ctx, store.NewFolder{ID: id, Parent: p.ID, UID: uid, Title: title, Path: p.Path + uid + "/"})
			if err != nil {
				return err
			}
			if ok {
				out.UID = uid
				return s.change(ctx, tx, rc, "folder", "folder.create", uid,
					map[string]any{"op": "add", "path": "", "value": map[string]any{"title": title, "parent": parent}})
			}
		}
		return errNoFreeUID
	})
	if err != nil {
		return core.Folder{}, err
	}
	return out, nil
}

// UpdateFolder renames a folder, moves it with all it holds, or both: one audit event for each of
// the two that changes something, folder.rename before folder.move.
func (s *Service) UpdateFolder(ctx context.Context, rc *core.RequestCtx, uid string, c core.FolderChange) (core.Folder, error) {
	switch {
	case uid == core.RootFolder:
		return core.Folder{}, refuse("", core.FolderIsRoot)
	case c.Title == nil && c.Parent == nil:
		return core.Folder{}, refuse("", core.FolderChangeRequired)
	}
	title := ""
	if c.Title != nil {
		var err error
		if title, err = folderTitle(*c.Title); err != nil {
			return core.Folder{}, err
		}
	}
	var out core.Folder
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		t, err := lockTree(ctx, tx, title)
		if err != nil {
			return err
		}
		f, err := t.own(uid)
		if err != nil {
			return err
		}
		from := t.parent(f)
		to, same, titleAt := from, asked, "/title"
		if c.Title == nil {
			title, same, titleAt = f.Title, sameAs(f), "/parent"
		}
		if c.Parent != nil {
			var ok bool
			if to, ok = t.byUID[*c.Parent]; !ok {
				return refuse("/parent", core.FolderParentUnknown)
			}
		}
		out = core.Folder{UID: uid, Title: title, Parent: to.UID}
		renamed, moved := title != f.Title, to.ID != from.ID
		switch {
		case !renamed && !moved:
			return nil
		case moved && t.holds(f, to):
			return refuse("/parent", core.FolderParentSubtree)
		case moved && t.depth(to)+t.height(f) > core.FolderDepthMax:
			return refuse("/parent", core.FolderParentTooDeep)
		case t.clash(to.ID, same, f.ID):
			return refuse(titleAt, core.FolderTitleTaken)
		}
		if err := tx.SetFolder(ctx, f.ID, title, to.ID); err != nil {
			return err
		}
		// The subfolders' rows come before the audit lock: a board write holds its folder and then wants it.
		if moved {
			if err := tx.MoveFolderPaths(ctx, f.Path, to.Path+uid+"/"); err != nil {
				return err
			}
		}
		if renamed {
			if err := s.change(ctx, tx, rc, "folder", "folder.rename", uid, replaced("/title", f.Title, title)...); err != nil {
				return err
			}
		}
		if !moved {
			return nil
		}
		return s.change(ctx, tx, rc, "folder", "folder.move", uid, replaced("/parent", from.UID, to.UID)...)
	})
	if err != nil {
		return core.Folder{}, err
	}
	return out, nil
}

// DeleteFolder soft-deletes a folder and moves its boards and folders to its parent; no board is
// deleted. A child folder whose title another folder there has refuses the whole delete.
func (s *Service) DeleteFolder(ctx context.Context, rc *core.RequestCtx, uid string) (core.FolderDeleted, error) {
	if uid == core.RootFolder {
		return core.FolderDeleted{}, refuse("", core.FolderIsRoot)
	}
	var out core.FolderDeleted
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		t, err := lockTree(ctx, tx, "")
		if err != nil {
			return err
		}
		f, err := t.own(uid)
		if err != nil {
			return err
		}
		to := t.parent(f)
		folders := []string{}
		for _, c := range t.children[f.ID] {
			switch {
			case c.Managed:
				return core.ErrFolderManaged
			case t.clash(to.ID, sameAs(c), f.ID):
				return &core.FolderError{Key: core.FolderDeleteNameTaken, Title: c.Title}
			}
			folders = append(folders, c.UID)
		}
		boards, err := tx.EmptyAndDeleteFolder(ctx, f, to.ID, to.Path)
		if err != nil {
			return err
		}
		out = core.FolderDeleted{Parent: to.UID, Boards: int64(len(boards)), Folders: int64(len(folders))}
		return s.change(ctx, tx, rc, "folder", "folder.delete", uid,
			map[string]any{"op": "test", "path": "", "value": map[string]any{"title": f.Title, "parent": to.UID, "boards": boards, "folders": folders}},
			map[string]any{"op": "remove", "path": ""})
	})
	if err != nil {
		return core.FolderDeleted{}, err
	}
	return out, nil
}

// boardFolder is the id of the live folder uid for a board write, held FOR SHARE until COMMIT. The root
// is made when missing and never held: it can't be deleted, and a hold would wait for folder writes.
func boardFolder(ctx context.Context, tx *store.OrgTx, uid string) (uuid.UUID, error) {
	if uid == core.RootFolder {
		return tx.EnsureRootFolder(ctx)
	}
	if err := tx.FolderLockTimeout(ctx); err != nil {
		return uuid.Nil, err
	}
	id, err := tx.ShareFolder(ctx, uid)
	if errors.Is(err, core.ErrNotFound) {
		return uuid.Nil, refuse("/folder", core.BoardFolderUnknown)
	}
	return id, err
}

// MoveBoard puts a live board into a folder, with a board.move audit event. Its version, ETag,
// stars, recent views and rule links stay, so an open editor gets no conflict.
func (s *Service) MoveBoard(ctx context.Context, rc *core.RequestCtx, uid string, m core.BoardMove) error {
	folder := m.Folder
	return s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		// boardFolder sets it for a folder only; the board's row is waited for in both cases.
		if err := tx.FolderLockTimeout(ctx); err != nil {
			return err
		}
		to, err := boardFolder(ctx, tx, folder)
		if err != nil {
			return err
		}
		id, _, _, err := tx.LockBoard(ctx, uid)
		if err != nil {
			return err
		}
		from, fromUID, err := tx.BoardFolder(ctx, id)
		if err != nil || from == to {
			return err
		}
		if err := tx.SetBoardFolder(ctx, id, to); err != nil {
			return err
		}
		return s.change(ctx, tx, rc, "board", "board.move", uid, replaced("/folder", fromUID, folder)...)
	})
}
