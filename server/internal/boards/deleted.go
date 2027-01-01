package boards

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Deleted boards, and how one comes back (#990, SRF-092): with its versions, its stars and its links to alert rules.

// ListDeletedBoards implements core.BoardHistory.
func (s *Service) ListDeletedBoards(ctx context.Context, rc *core.RequestCtx, f core.DeletedBoardFilter) ([]core.DeletedBoard, *core.DeletedBoardCursor, error) {
	var out []core.DeletedBoard
	var next *core.DeletedBoardCursor
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, next, err = tx.DeletedBoards(ctx, rc.Actor.Viewer(), f)
		return err
	})
	return out, next, err
}

// returnAttempts bounds how often a return starts again.
const returnAttempts = 3

// errReturnAgain is a board that got another uid, folder or area, or came back, while its return waited for a lock.
var errReturnAgain = errors.New("boards: the deleted board changed while it was brought back")

// ReturnBoard implements core.BoardHistory.
func (s *Service) ReturnBoard(ctx context.Context, rc *core.RequestCtx, uid string, r core.BoardReturn) (core.BoardReturned, error) {
	edits, err := s.authz.BoardAllowed(ctx, rc, core.PermBoardWrite, uid)
	if err != nil {
		return core.BoardReturned{}, err
	}
	var out core.BoardReturned
	for range returnAttempts {
		err = s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
			var err error
			out, err = s.returnBoard(ctx, tx, rc, uid, r, edits)
			return err
		})
		if !errors.Is(err, errReturnAgain) {
			break
		}
	}
	if err != nil {
		return core.BoardReturned{}, err
	}
	return out, nil
}

// returnBoard is one attempt. It holds the folder before the board, as every board write does, and asks for the board again under both.
func (s *Service) returnBoard(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, uid string, r core.BoardReturn, edits bool) (core.BoardReturned, error) {
	var none core.BoardReturned
	asked := r.Folder
	viewer := rc.Actor.Viewer()
	// boardFolder sets it for a folder only; the board's row is waited for in both cases.
	if err := tx.FolderLockTimeout(ctx); err != nil {
		return none, err
	}
	b, err := tx.HistoryBoard(ctx, viewer, uid, edits)
	if err != nil {
		return none, err
	}
	out := core.BoardReturned{UID: b.UID, Title: b.Title, Version: b.Version, ETag: b.ETag, LinkTaken: b.LinkTaken,
		BoardPlace: core.BoardPlace{Folder: b.Folder, Personal: b.Personal}}
	if !b.Deleted {
		return s.cameBack(ctx, tx, viewer, b, out)
	}
	if asked != "" {
		out.Folder = asked
	}
	to, personal, err := s.boardFolder(ctx, tx, viewer, out.Folder)
	var fe *core.FolderError
	switch {
	case asked == "" && (errors.As(err, &fe) || err == nil && personal != b.Personal):
		return none, errReturnAgain
	case err != nil:
		return none, err
	case personal != b.Personal:
		return none, refuse("/folder", core.BoardFolderArea)
	case b.Private && !r.ShowPrivate:
		// As a move to Shared: it would show to everybody what somebody deleted in private.
		return none, core.ErrVersionPrivate
	}
	err = tx.LockDeletedBoard(ctx, b.ID)
	if err == nil {
		var now store.HistoryBoard
		if now, err = tx.HistoryBoard(ctx, viewer, uid, edits); err == nil && now != b {
			return none, errReturnAgain
		}
	}
	if errors.Is(err, core.ErrNotFound) {
		return none, errReturnAgain
	}
	if err != nil {
		return none, err
	}
	if out.ETag, err = tx.ReturnBoard(ctx, b.ID, to); err != nil {
		return none, err
	}
	if err := returned(ctx, tx, rc.Actor, b.ID, to, personal); err != nil {
		return none, err
	}
	locks, err := tx.LockLinkBoards(ctx, []string{uid})
	if err != nil {
		return none, err
	}
	if err := tx.UnmarkGoneLinks(ctx, uid, b.ID); err != nil {
		return none, err
	}
	if err := linkstate.RecomputeLocked(ctx, tx, locks, uid); err != nil {
		return none, err
	}
	var diff []map[string]any
	if out.Folder != b.Folder && !personal {
		diff = replaced("/folder", b.Folder, out.Folder)
	}
	if err := s.change(ctx, tx, rc, "board", "board.undelete", uid, b.ID, diff...); err != nil {
		return none, err
	}
	out.Changed = true
	out.Titles, err = tx.FolderTitles(ctx, viewer, to)
	return out, err
}

// cameBack is the answer about a live board: as it is, when coming back was the last that happened to it.
func (s *Service) cameBack(ctx context.Context, tx *store.OrgTx, viewer uuid.UUID, b store.HistoryBoard, out core.BoardReturned) (core.BoardReturned, error) {
	back, taken, err := tx.LastReturn(ctx, viewer, b)
	if err != nil {
		return out, err
	}
	if !back {
		return out, core.ErrBoardNotDeleted
	}
	out.LinkTaken = taken
	out.Titles, err = tx.FolderTitles(ctx, viewer, b.FolderID)
	return out, err
}

// returned writes the return of a board that is live again in a folder.
func returned(ctx context.Context, tx *store.OrgTx, by core.Actor, board, folder uuid.UUID, personal bool) error {
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("boards: new event id: %w", err)
	}
	ways, err := tx.FolderWays(ctx, []uuid.UUID{folder})
	if err != nil {
		return err
	}
	return tx.InsertBoardEvents(ctx, store.EventUndelete, by, "", eventArea(personal), []store.BoardEvent{{ID: id, Board: board, To: ways[folder]}})
}
