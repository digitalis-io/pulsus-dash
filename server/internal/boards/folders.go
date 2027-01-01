package boards

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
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
// board write into a folder holds that folder FOR SHARE instead, which a delete or move of it waits for.
// Lock order: tree root, folder rows, rule rows, board rows, link locks, audit chain. The areas Shared and
// Personal (#879) are in areas.go.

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

// folderTree is the live folders the caller may see, under the tree lock: Shared below root and, once it
// exists, their Personal area below personal. Deleted folders are in none of its answers.
type folderTree struct {
	root     store.FolderRow
	personal store.FolderRow
	byUID    map[string]store.FolderRow
	byID     map[uuid.UUID]store.FolderRow
	children map[uuid.UUID][]store.FolderRow
}

// lockTree takes the tree lock and reads the caller's tree. title is what the rows' Same compares with. to
// is the folder the write goes to, "" for none: the first write to Personal makes that area's root.
func (s *Service) lockTree(ctx context.Context, tx *store.OrgTx, viewer uuid.UUID, title, to string) (*folderTree, error) {
	if err := tx.LockFolderTree(ctx); err != nil {
		return nil, err
	}
	if to == core.PersonalFolder && viewer != uuid.Nil {
		if _, err := tx.EnsurePersonalRoot(ctx, viewer, s.newUID); err != nil {
			return nil, err
		}
	}
	return readTree(ctx, tx, viewer, title)
}

// readTree is lockTree without the lock, for a read.
func readTree(ctx context.Context, tx *store.OrgTx, viewer uuid.UUID, title string) (*folderTree, error) {
	rows, err := tx.FoldersForWrite(ctx, viewer, title)
	if err != nil {
		return nil, err
	}
	t := &folderTree{byUID: map[string]store.FolderRow{}, byID: map[uuid.UUID]store.FolderRow{}, children: map[uuid.UUID][]store.FolderRow{}}
	for _, r := range rows {
		t.byUID[r.UID], t.byID[r.ID] = r, r
		switch r.UID {
		case core.RootFolder:
			t.root = r
		case core.PersonalFolder:
			t.personal = r
		}
	}
	for _, r := range rows {
		if !isArea(r.UID) {
			p := t.parent(r)
			t.children[p.ID] = append(t.children[p.ID], r)
		}
	}
	return t, nil
}

// area is the root of the area f is in.
func (t *folderTree) area(f store.FolderRow) store.FolderRow {
	if f.Personal {
		return t.personal
	}
	return t.root
}

// size is the folders of f's area, its root not counted.
func (t *folderTree) size(f store.FolderRow) int {
	n := -1
	for _, r := range t.byID {
		if r.Personal == f.Personal {
			n++
		}
	}
	return n
}

// parent is f's parent, the root of its area when it has none that is live.
func (t *folderTree) parent(f store.FolderRow) store.FolderRow {
	if p, ok := t.byID[f.Parent]; ok {
		return p
	}
	return t.area(f)
}

// depth is the levels from the root of its area down to f: 0 for the root.
func (t *folderTree) depth(f store.FolderRow) int {
	n := 0
	for ; !isArea(f.UID) && n <= len(t.byID); f = t.parent(f) {
		n++
	}
	return n
}

// height is the levels of f and all below it: 1 for a folder without folders. count is their number. Ask
// them only after holds refused a cycle.
func (t *folderTree) height(f store.FolderRow) int {
	n := 0
	for _, c := range t.children[f.ID] {
		n = max(n, t.height(c))
	}
	return n + 1
}

func (t *folderTree) count(f store.FolderRow) int {
	n := 1
	for _, c := range t.children[f.ID] {
		n += t.count(c)
	}
	return n
}

// holds reports whether d is f or lies below it.
func (t *folderTree) holds(f, d store.FolderRow) bool {
	for n := 0; n <= len(t.byID); n++ {
		if d.ID == f.ID {
			return true
		}
		if isArea(d.UID) {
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

// clash is the uid of a folder in parent that same holds for, but the folder but; "" for none.
func (t *folderTree) clash(parent uuid.UUID, same func(store.FolderRow) bool, but uuid.UUID) string {
	for _, c := range t.children[parent] {
		if c.ID != but && same(c) {
			return c.UID
		}
	}
	return ""
}

// folderAs is f as an answer has it, with the title and parent given.
func folderAs(f store.FolderRow, title, parent string) core.Folder {
	return core.Folder{UID: f.UID, Title: title, Parent: parent, ETag: folderTag(f.ID, title, parent)}
}

// folderTag is a folder's ETag: 16 hex digits over what a change of it changes, and its id, so that the next folder of a uid has
// another. No column holds it.
func folderTag(id uuid.UUID, title, parent string) string {
	sum := sha256.Sum256([]byte(id.String() + "\x00" + parent + "\x00" + title))
	return hex.EncodeToString(sum[:8])
}

// unchanged is a *core.FolderConflictError unless f still has the ETag, "" for any.
func (t *folderTree) unchanged(f store.FolderRow, etag string) error {
	if cur := folderAs(f, f.Title, t.parent(f).UID); etag != "" && etag != cur.ETag {
		return &core.FolderConflictError{Current: cur}
	}
	return nil
}

// titleTaken refuses a title that the folder uid has.
func titleTaken(pointer, uid string) error {
	return &core.FolderError{Pointer: pointer, Key: core.FolderTitleTaken, UID: uid}
}

// askedTitle is the clash with the title the tree was read with; sameAs with the title of f.
func askedTitle(c store.FolderRow) bool { return c.Same }
func sameAs(f store.FolderRow) func(store.FolderRow) bool {
	return func(c store.FolderRow) bool { return c.Fold == f.Fold }
}

// change appends the audit event of a change of the board or folder subject that makes no version; ops is its RFC 6902 patch, none for a change in a
// Personal area.
func (s *Service) change(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, kind, action, uid string, subject uuid.UUID, ops ...map[string]any) error {
	var diff []byte
	if len(ops) > 0 {
		var err error
		if diff, err = spec.Canonical(ops); err != nil {
			return err
		}
	}
	ev, err := s.event(rc, action, uid, subject, 0, diff)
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

// Tree returns the folders and boards the caller may see, both from one moment.
func (s *Service) Tree(ctx context.Context, rc *core.RequestCtx) (core.BoardTree, error) {
	var out core.BoardTree
	err := s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		if out, err = tx.BoardTree(ctx, rc.Actor.Viewer()); err != nil {
			return err
		}
		out.Private, err = tx.SignInOn(ctx)
		// Whoever comes with a token is somebody of their own, on or off.
		out.Private = out.Private || rc.Actor.Token != uuid.Nil
		return err
	})
	return out, err
}

// GetFolder implements core.Folders.
func (s *Service) GetFolder(ctx context.Context, rc *core.RequestCtx, uid string) (core.Folder, error) {
	var out core.Folder
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		t, err := readTree(ctx, tx, rc.Actor.Viewer(), "")
		if err != nil {
			return err
		}
		f, ok := t.byUID[uid]
		if !ok || isArea(uid) {
			return core.ErrFolderNotFound
		}
		out = folderAs(f, f.Title, t.parent(f).UID)
		return nil
	})
	return out, err
}

// CreateFolder creates a folder in parent, with a folder.create audit event.
func (s *Service) CreateFolder(ctx context.Context, rc *core.RequestCtx, title, parent string) (core.Folder, error) {
	return s.CreateFolderAs(ctx, rc, title, parent, "")
}

// freeFolder takes the uid from a deleted folder that the caller may see: it gets the uid fresh, and the alert rules that are still filed
// in it go to the top of Shared, since they would show that one. No such folder is a *core.UIDTakenError.
func (s *Service) freeFolder(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, root uuid.UUID, uid, fresh string) error {
	f, err := tx.DeletedFolder(ctx, rc.Actor.Viewer(), uid)
	if errors.Is(err, core.ErrNotFound) {
		return &core.UIDTakenError{}
	}
	if err != nil {
		return err
	}
	if err := tx.FreeFolderUID(ctx, f, uid, fresh); err != nil {
		return err
	}
	rules, err := tx.RulesForMove(ctx, []uuid.UUID{f.ID})
	if err != nil {
		return err
	}
	ops := replaced("/uid", uid, fresh)
	if len(rules) > 0 {
		ids, uids := make([]uuid.UUID, 0, len(rules)), make([]string, 0, len(rules))
		for _, r := range rules {
			ids, uids = append(ids, r.ID), append(uids, r.UID)
		}
		if err := tx.RefileRules(ctx, ids, root); err != nil {
			return err
		}
		ops = append(ops, map[string]any{"op": "add", "path": "/rules", "value": uids})
	}
	return s.change(ctx, tx, rc, "folder", "folder.uid.free", uid, f.ID, unless(f.Personal, ops)...)
}

// CreateFolderAs implements core.Folders.
func (s *Service) CreateFolderAs(ctx context.Context, rc *core.RequestCtx, title, parent, asked string) (core.Folder, error) {
	title, err := folderTitle(title)
	if err != nil {
		return core.Folder{}, err
	}
	if isArea(asked) {
		return core.Folder{}, refuse("/uid", core.FolderUIDReserved)
	}
	out := core.Folder{Title: title, Parent: parent}
	err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		t, err := s.lockTree(ctx, tx, rc.Actor.Viewer(), title, parent)
		if err != nil {
			return err
		}
		// First, so that a create sent twice hears of its uid and not of its title.
		if _, taken := t.byUID[asked]; taken {
			return &core.UIDTakenError{UID: asked}
		}
		p, ok := t.byUID[parent]
		have := t.clash(p.ID, askedTitle, uuid.Nil)
		switch {
		case !ok:
			return refuse("/parent", core.FolderParentUnknown)
		case t.depth(p) >= core.FolderDepthMax:
			return refuse("/parent", core.FolderParentTooDeep)
		case have != "":
			return titleTaken("/title", have)
		case t.size(p) >= core.FoldersMax:
			return refuse("", core.FolderTooMany)
		}
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("boards: new folder id: %w", err)
		}
		for range uidAttempts {
			fresh, err := s.newUID()
			if err != nil {
				return err
			}
			uid := asked
			if asked == "" {
				uid = fresh
			}
			ok, err := tx.InsertFolder(ctx, store.NewFolder{ID: id, Parent: p.ID, UID: uid, Title: title, Path: p.Path + uid + "/"})
			if err != nil {
				return err
			}
			if ok {
				out.UID, out.ETag = uid, folderTag(id, title, parent)
				return s.change(ctx, tx, rc, "folder", "folder.create", uid, id,
					unless(p.Personal, []map[string]any{{"op": "add", "path": "", "value": map[string]any{"title": title, "parent": parent}}})...)
			}
			if asked != "" {
				if err := s.freeFolder(ctx, tx, rc, t.root.ID, asked, fresh); err != nil {
					return err
				}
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
// the two that changes something, folder.rename before folder.move. A move to the other area is
// moveArea; one to Personal that takes something from others needs c.Confirm (*core.MoveConfirmError), one
// from a private Personal c.Shares (*core.MoveShareError).
func (s *Service) UpdateFolder(ctx context.Context, rc *core.RequestCtx, uid string, c core.FolderChange) (core.Folder, error) {
	switch {
	case isArea(uid):
		return core.Folder{}, refuse("", core.FolderIsRoot)
	case c.Title == nil && c.Parent == nil:
		return core.Folder{}, refuse("", core.FolderChangeRequired)
	}
	title, parent := "", ""
	if c.Parent != nil {
		parent = *c.Parent
	}
	if c.Title != nil {
		var err error
		if title, err = folderTitle(*c.Title); err != nil {
			return core.Folder{}, err
		}
	}
	var out core.Folder
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		t, err := s.lockTree(ctx, tx, rc.Actor.Viewer(), title, parent)
		if err != nil {
			return err
		}
		f, err := t.own(uid)
		if err != nil {
			return err
		}
		if err := t.unchanged(f, c.IfMatch); err != nil {
			return err
		}
		from := t.parent(f)
		to, same, titleAt := from, askedTitle, "/title"
		if c.Title == nil {
			title, same, titleAt = f.Title, sameAs(f), "/parent"
		}
		if c.Parent != nil {
			var ok bool
			if to, ok = t.byUID[parent]; !ok {
				return refuse("/parent", core.FolderParentUnknown)
			}
		}
		out = folderAs(f, title, to.UID)
		renamed, moved := title != f.Title, to.ID != from.ID
		// Whether either side is personal: the audit then says nothing of titles or places.
		hidden := from.Personal || to.Personal
		have := t.clash(to.ID, same, f.ID)
		switch {
		case !renamed && !moved:
			return nil
		case moved && t.holds(f, to):
			return refuse("/parent", core.FolderParentSubtree)
		case moved && t.depth(to)+t.height(f) > core.FolderDepthMax:
			return refuse("/parent", core.FolderParentTooDeep)
		case have != "":
			return titleTaken(titleAt, have)
		case from.Personal != to.Personal && t.size(to)+t.count(f) > core.FoldersMax:
			return refuse("", core.FolderTooMany)
		}
		crosses := from.Personal != to.Personal
		var left map[uuid.UUID]string
		if crosses && to.Personal {
			// The ways as people knew them: what follows renames the folder and hides it.
			folders, err := tx.SubtreeFolders(ctx, f.Path)
			if err != nil {
				return err
			}
			if left, err = tx.FolderWays(ctx, folders); err != nil {
				return err
			}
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
		var crossed []map[string]any
		if crosses {
			m := areaMove{by: rc.Actor, root: t.root.ID, mine: t.personal.ID, path: to.Path + uid + "/", personal: to.Personal, left: left}
			if crossed, err = s.moveArea(ctx, tx, m, answer{c.Confirm, c.Shares}); err != nil {
				return err
			}
		}
		if renamed {
			if err := s.change(ctx, tx, rc, "folder", "folder.rename", uid, f.ID, unless(hidden, replaced("/title", f.Title, title))...); err != nil {
				return err
			}
		}
		switch {
		case !moved:
			return nil
		case crossed != nil:
			return s.change(ctx, tx, rc, "folder", "folder.move", uid, f.ID, crossed...)
		}
		return s.change(ctx, tx, rc, "folder", "folder.move", uid, f.ID, unless(hidden, replaced("/parent", from.UID, to.UID))...)
	})
	if err != nil {
		return core.Folder{}, s.asked(ctx, rc, err)
	}
	return out, nil
}

// DeleteFolder soft-deletes a folder and moves its boards, with an event for each live one (T11-029), and folders to its parent; no board is
// deleted. A child folder whose title another folder there has refuses the whole delete.
func (s *Service) DeleteFolder(ctx context.Context, rc *core.RequestCtx, uid string, d core.FolderDelete) (core.FolderDeleted, error) {
	if isArea(uid) {
		return core.FolderDeleted{}, refuse("", core.FolderIsRoot)
	}
	var out core.FolderDeleted
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		t, err := s.lockTree(ctx, tx, rc.Actor.Viewer(), "", "")
		if err != nil {
			return err
		}
		f, err := t.own(uid)
		if err != nil {
			return err
		}
		if err := t.unchanged(f, d.IfMatch); err != nil {
			return err
		}
		if d.IfEmpty {
			used, err := tx.FolderInUse(ctx, f.ID)
			if err != nil {
				return err
			}
			if used || len(t.children[f.ID]) > 0 {
				return core.ErrFolderNotEmpty
			}
		}
		to := t.parent(f)
		folders := []string{}
		for _, c := range t.children[f.ID] {
			switch {
			case c.Managed:
				return core.ErrFolderManaged
			case t.clash(to.ID, sameAs(c), f.ID) != "":
				return &core.FolderError{Key: core.FolderDeleteNameTaken, Title: c.Title}
			}
			folders = append(folders, c.UID)
		}
		ways, err := tx.FolderWays(ctx, []uuid.UUID{f.ID, to.ID})
		if err != nil {
			return err
		}
		live, err := tx.EmptyAndDeleteFolder(ctx, f, to.ID, to.Path)
		if err != nil {
			return err
		}
		if err := moved(ctx, tx, rc.Actor, f.Personal, f.Personal, live, folderOf(ways), func(store.MovedBoard) string { return ways[to.ID] }); err != nil {
			return err
		}
		boards := make([]string, 0, len(live))
		for _, b := range live {
			boards = append(boards, b.UID)
		}
		out = core.FolderDeleted{Parent: to.UID, Boards: int64(len(boards)), Folders: int64(len(folders))}
		return s.change(ctx, tx, rc, "folder", "folder.delete", uid, f.ID, unless(f.Personal, []map[string]any{
			{"op": "test", "path": "", "value": map[string]any{"title": f.Title, "parent": to.UID, "boards": boards, "folders": folders}},
			{"op": "remove", "path": ""}})...)
	})
	if err != nil {
		return core.FolderDeleted{}, err
	}
	return out, nil
}

// boardFolder is the id of the live folder uid for a board write, held FOR SHARE until COMMIT, and whether
// it is personal. The root of an area is made when missing. Shared's is never held: it can't be deleted or moved,
// and a hold would wait for folder writes. Personal's is held, since the whole area can be shared (#60). A caller without an id has no Personal area.
func (s *Service) boardFolder(ctx context.Context, tx *store.OrgTx, viewer uuid.UUID, uid string) (uuid.UUID, bool, error) {
	if uid == core.RootFolder {
		id, err := tx.EnsureRootFolder(ctx)
		return id, false, err
	}
	if err := tx.FolderLockTimeout(ctx); err != nil {
		return uuid.Nil, false, err
	}
	if uid == core.PersonalFolder && viewer != uuid.Nil {
		id, err := tx.HoldPersonalRoot(ctx, viewer, s.newUID)
		return id, true, err
	}
	id, personal, err := tx.ShareFolder(ctx, viewer, uid)
	if errors.Is(err, core.ErrNotFound) {
		return uuid.Nil, false, refuse("/folder", core.BoardFolderUnknown)
	}
	return id, personal, err
}

// MoveBoard puts a live board into a folder, with a board.move audit event and its own (T11-029). Its version, ETag,
// stars, recent views and rule links stay, so an open editor gets no conflict. A move to the other area
// recomputes the states of its links; one to Personal that takes something from others needs m.Confirm
// (*core.MoveConfirmError), one from a private Personal m.Shares (*core.MoveShareError).
func (s *Service) MoveBoard(ctx context.Context, rc *core.RequestCtx, uid string, m core.BoardMove) error {
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		// boardFolder sets it for a folder only; the board's row is waited for in both cases.
		if err := tx.FolderLockTimeout(ctx); err != nil {
			return err
		}
		to, personal, err := s.boardFolder(ctx, tx, rc.Actor.Viewer(), m.Folder)
		if err != nil {
			return err
		}
		at, err := tx.LockBoard(ctx, rc.Actor.Viewer(), uid)
		if err != nil || at.FolderID == to {
			return err
		}
		if err := tx.SetBoardFolder(ctx, at.ID, to); err != nil {
			return err
		}
		ways, err := tx.FolderWays(ctx, []uuid.UUID{at.FolderID, to})
		if err != nil {
			return err
		}
		board := store.MovedBoard{ID: at.ID, UID: uid, Folder: at.FolderID, Live: true}
		if err := moved(ctx, tx, rc.Actor, at.Personal, personal, []store.MovedBoard{board}, folderOf(ways), func(store.MovedBoard) string { return ways[to] }); err != nil {
			return err
		}
		if at.Personal == personal {
			return s.change(ctx, tx, rc, "board", "board.move", uid, at.ID, unless(personal, replaced("/folder", at.Folder, m.Folder))...)
		}
		if err := s.moveBoards(ctx, tx, []store.MovedBoard{board}, nil, personal, answer{m.Confirm, m.Shares}); err != nil {
			return err
		}
		return s.change(ctx, tx, rc, "board", "board.move", uid, at.ID, replaced("/area", areaName(at.Personal), areaName(personal))...)
	})
	return s.asked(ctx, rc, err)
}
