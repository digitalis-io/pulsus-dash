package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The moves and deletions of boards, which make no version (T11-029).

// The kinds of a board's events.
const (
	EventMove   = "move"
	EventDelete = "delete"
)

// The areas of an event.
const (
	AreaShared   = "shared"
	AreaPersonal = "personal"
)

// BoardEvent is what happened to one board. From and To are ways to folders (FolderWays), and FromFolder the one it left; they are kept for a
// folder in Shared only.
type BoardEvent struct {
	ID, Board, FromFolder uuid.UUID
	From, To              string
}

// InsertBoardEvents writes an event of one kind by one person for each of the boards, whose rows the transaction holds and whose folder is
// already the new one. fromArea and toArea are AreaShared, AreaPersonal or "" for none. Whether it is private the database says.
func (t *OrgTx) InsertBoardEvents(ctx context.Context, kind string, by core.Actor, fromArea, toArea string, events []BoardEvent) error {
	if len(events) == 0 {
		return nil
	}
	n := len(events)
	p := dbgen.InsertBoardEventsParams{OrgID: pgUUID(t.org), Kind: kind, AuthorKind: string(by.Kind), AuthorID: nullUUID(by.ID), FromArea: nullText(fromArea), ToArea: nullText(toArea),
		Ids: make([]pgtype.UUID, 0, n), Boards: make([]pgtype.UUID, 0, n), FromFolders: make([]pgtype.UUID, 0, n), FromWays: make([]string, 0, n), ToWays: make([]string, 0, n)}
	for _, e := range events {
		p.Ids, p.Boards, p.FromFolders = append(p.Ids, pgUUID(e.ID)), append(p.Boards, pgUUID(e.Board)), append(p.FromFolders, nullUUID(e.FromFolder))
		p.FromWays, p.ToWays = append(p.FromWays, e.From), append(p.ToWays, e.To)
	}
	if err := t.q.InsertBoardEvents(ctx, p); err != nil {
		return fmt.Errorf("store: board events: %w", err)
	}
	return nil
}

// FolderWays is the titles on the way to each of the folders that is in Shared, as an event keeps them: "" for the top. A folder in a
// Personal area has none.
func (t *OrgTx) FolderWays(ctx context.Context, folders []uuid.UUID) (map[uuid.UUID]string, error) {
	rows, err := t.q.FolderWays(ctx, dbgen.FolderWaysParams{OrgID: pgUUID(t.org), Ids: pgUUIDs(folders)})
	if err != nil {
		return nil, folderErr("folder ways", err)
	}
	out := make(map[uuid.UUID]string, len(rows))
	for _, r := range rows {
		out[uuid.UUID(r.ID.Bytes)] = r.Way
	}
	return out, nil
}

// KeepPrivateDeleted puts those of the boards that were deleted in private, and that are on their way to Shared, at the top of their owner's
// Personal area, the folder top, and returns their ids (T11-031).
func (t *OrgTx) KeepPrivateDeleted(ctx context.Context, boards []uuid.UUID, top uuid.UUID) (map[uuid.UUID]bool, error) {
	rows, err := t.q.KeepPrivateDeleted(ctx, dbgen.KeepPrivateDeletedParams{OrgID: pgUUID(t.org), Ids: pgUUIDs(boards), Top: pgUUID(top)})
	if err != nil {
		return nil, folderErr("keep private deleted boards", err)
	}
	out := make(map[uuid.UUID]bool, len(rows))
	for _, r := range rows {
		out[uuid.UUID(r.Bytes)] = true
	}
	return out, nil
}

// HistoryBoard is a board whose history is asked for.
type HistoryBoard struct {
	core.HistoryBoard
	ID uuid.UUID
}

// HistoryBoard is TODO.
func (t *OrgTx) HistoryBoard(context.Context, uuid.UUID, string, bool) (HistoryBoard, error) {
	return HistoryBoard{}, errTODO
}

var errTODO = errors.New("not yet")

// BoardVersions is TODO.
func (t *OrgTx) BoardVersions(context.Context, uuid.UUID, uuid.UUID, int64, int) ([]core.BoardVersionInfo, bool, error) {
	return nil, false, errTODO
}
