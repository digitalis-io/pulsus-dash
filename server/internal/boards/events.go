package boards

import (
	"context"
	"fmt"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// What a board's history keeps beside its specs (#990): the facts of each save (ADR-0104), and the moves and deletions, which
// make no version (T11-029). Both are written in the transaction of the change, before its audit entry: that one's lock is the organisation's.

// facts is what a save changed, as its version keeps it.
func facts(from, to spec.Board) ([]byte, error) { return spec.Changes(from, to).Encode() }

// eventArea is an area in an event.
func eventArea(personal bool) string {
	if personal {
		return store.AreaPersonal
	}
	return store.AreaShared
}

// moved writes the moves of boards that are in their new folder, as one statement. left and to are the ways to the folders each left and is in now.
func moved(ctx context.Context, tx *store.OrgTx, by core.Actor, fromPersonal, toPersonal bool, boards []store.MovedBoard, left, to func(store.MovedBoard) string) error {
	events := make([]store.BoardEvent, 0, len(boards))
	for _, b := range boards {
		id, err := core.NewID()
		if err != nil {
			return fmt.Errorf("boards: new event id: %w", err)
		}
		events = append(events, store.BoardEvent{ID: id, Board: b.ID, FromFolder: b.Folder, From: left(b), To: to(b)})
	}
	return tx.InsertBoardEvents(ctx, store.EventMove, by, eventArea(fromPersonal), eventArea(toPersonal), events)
}

// folderOf is the way to the folder of a board in ways.
func folderOf(ways map[uuid.UUID]string) func(store.MovedBoard) string {
	return func(b store.MovedBoard) string { return ways[b.Folder] }
}

// softDelete deletes a board whose row the transaction holds, with its event.
func softDelete(ctx context.Context, tx *store.OrgTx, by core.Actor, at store.LockedBoard) error {
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("boards: new event id: %w", err)
	}
	ways, err := tx.FolderWays(ctx, []uuid.UUID{at.FolderID})
	if err != nil {
		return err
	}
	if err := tx.InsertBoardEvents(ctx, store.EventDelete, by, eventArea(at.Personal), "", []store.BoardEvent{{ID: id, Board: at.ID, FromFolder: at.FolderID, From: ways[at.FolderID]}}); err != nil {
		return err
	}
	return tx.SoftDeleteBoard(ctx, at.ID, id)
}
