package store

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The moves and deletions of boards, which make no version (T11-029).

// The kinds of a board's events.
const (
	EventMove     = "move"
	EventDelete   = "delete"
	EventUndelete = "undelete"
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

// HistoryBoard is a board whose history is asked for. Folder is where it is, or would come back to, by the uid: core.RootFolder or core.PersonalFolder at
// the top of an area. LinkTaken: it got another uid since it was deleted. Private: it is deleted
// and in Shared, but its deletion isn't everybody's.
type HistoryBoard struct {
	core.HistoryBoard
	ID, FolderID        uuid.UUID
	Folder              string
	Personal, LinkTaken bool
	Private             bool
}

// HistoryBoard is the board with the uid, or core.ErrNotFound when there is none whose history the viewer may see (T11-031). edits says that they may
// edit boards: a deleted one is for those alone.
func (t *OrgTx) HistoryBoard(ctx context.Context, viewer uuid.UUID, uid string, edits bool) (HistoryBoard, error) {
	r, err := t.q.HistoryBoard(ctx, dbgen.HistoryBoardParams{OrgID: pgUUID(t.org), Uid: uid, Viewer: pgUUID(viewer), Edits: edits})
	if err != nil {
		return HistoryBoard{}, notFound("history board", err)
	}
	return HistoryBoard{ID: uuid.UUID(r.ID.Bytes), FolderID: uuid.UUID(r.FolderID.Bytes), Folder: r.Folder, Personal: r.Personal, LinkTaken: r.LinkTaken, Private: r.Private, HistoryBoard: core.HistoryBoard{UID: r.Uid, Title: r.Title, Version: r.HeadVersion, ETag: r.Etag, Deleted: r.Deleted}}, nil
}

// ShownVersion is a version that shows to the viewer. Changes is as it is stored (spec.DecodeChanges). AfterShown says that the version before shows too, without which nobody is
// told what changed. WasLive: it is or was the live version in Shared, so that everybody who can open the board has seen it.
type ShownVersion struct {
	core.BoardVersionInfo
	AfterShown, WasLive bool
}

// BoardVersions is at most limit versions older than before, 0 for the newest, that the viewer may see of a board that HistoryBoard gave, newest first, and
// whether there are more.
func (t *OrgTx) BoardVersions(ctx context.Context, viewer, board uuid.UUID, before int64, limit int) ([]ShownVersion, bool, error) {
	out, err := t.boardVersions(ctx, dbgen.BoardVersionsParams{Viewer: pgUUID(viewer), Board: pgUUID(board), Before: pgtype.Int8{Int64: before, Valid: before > 0},
		Lim: int32(limit + 1)}) //nolint:gosec // the caller's limit is at most 200
	if len(out) > limit {
		return out[:limit], true, err
	}
	return out, false, err
}

// BoardVersionsOf is those of the versions that the viewer may see, by number.
func (t *OrgTx) BoardVersionsOf(ctx context.Context, viewer, board uuid.UUID, versions []int64) (map[int64]ShownVersion, error) {
	vs, err := t.boardVersions(ctx, dbgen.BoardVersionsParams{Viewer: pgUUID(viewer), Board: pgUUID(board), Numbers: versions, Lim: int32(len(versions))}) //nolint:gosec // one or two
	out := make(map[int64]ShownVersion, len(vs))
	for _, v := range vs {
		out[v.Version] = v
	}
	return out, err
}

func (t *OrgTx) boardVersions(ctx context.Context, p dbgen.BoardVersionsParams) ([]ShownVersion, error) {
	p.OrgID = pgUUID(t.org)
	rows, err := t.q.BoardVersions(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: board versions: %w", err)
	}
	out := make([]ShownVersion, 0, len(rows))
	authors := make([]*core.Actor, len(rows))
	for i, r := range rows {
		v := ShownVersion{AfterShown: r.AfterShown, WasLive: r.WasLive, BoardVersionInfo: core.BoardVersionInfo{Version: r.Version, SchemaVersion: r.SchemaVersion, CreatedAt: r.CreatedAt.Time,
			Author: actorOf(r.AuthorKind, r.AuthorID), Private: r.Private, Others: r.Others, Bare: !r.Whole}}
		if r.Whole {
			v.Source, v.Message, v.ImportName, v.RestoredFrom, v.Changes = r.Source, text(r.Message), text(r.ImportName), r.RestoredFrom.Int64, r.Changes
		}
		out = append(out, v)
		authors[i] = &out[i].Author
	}
	return out, t.NameActors(ctx, authors...)
}

// BoardEvents is what happened to a board that HistoryBoard gave, from a version on and before another, 0 for no such bound, newest first and at most
// core.BoardEventsMax, as far as the viewer may see it.
func (t *OrgTx) BoardEvents(ctx context.Context, viewer, board uuid.UUID, from, before int64) ([]core.BoardHistoryEvent, error) {
	rows, err := t.q.BoardEvents(ctx, dbgen.BoardEventsParams{OrgID: pgUUID(t.org), Board: pgUUID(board), Viewer: pgUUID(viewer), FromVersion: from,
		Before: pgtype.Int8{Int64: before, Valid: before > 0}, Lim: core.BoardEventsMax})
	if err != nil {
		return nil, fmt.Errorf("store: board events: %w", err)
	}
	out := make([]core.BoardHistoryEvent, 0, len(rows))
	authors := make([]*core.Actor, len(rows))
	for i, r := range rows {
		out = append(out, core.BoardHistoryEvent{Kind: r.Kind, Version: r.Version, At: r.At.Time, Author: actorOf(r.AuthorKind, r.AuthorID), Private: r.Private,
			FromArea: text(r.FromArea), ToArea: text(r.ToArea), From: r.FromTitles, To: r.ToTitles})
		authors[i] = &out[i].Author
	}
	return out, t.NameActors(ctx, authors...)
}

// StoredSpec is the spec of a version as it was written.
type StoredSpec struct {
	Spec          []byte
	SchemaVersion int64
}

// BoardVersionSpecs reads the specs of versions that the viewer may see, by number.
func (t *OrgTx) BoardVersionSpecs(ctx context.Context, viewer, board uuid.UUID, versions []int64) (map[int64]StoredSpec, error) {
	rows, err := t.q.BoardVersionSpecs(ctx, dbgen.BoardVersionSpecsParams{OrgID: pgUUID(t.org), Board: pgUUID(board), Versions: versions, Viewer: pgUUID(viewer)})
	if err != nil {
		return nil, fmt.Errorf("store: board version specs: %w", err)
	}
	out := make(map[int64]StoredSpec, len(rows))
	for _, r := range rows {
		out[r.Version] = StoredSpec{Spec: r.Spec, SchemaVersion: r.SchemaVersion}
	}
	return out, nil
}

// DeletedBoards is at most f.Limit deleted boards that show to the viewer, who may edit boards, the last deleted first, and where the next page starts.
func (t *OrgTx) DeletedBoards(ctx context.Context, viewer uuid.UUID, f core.DeletedBoardFilter) ([]core.DeletedBoard, *core.DeletedBoardCursor, error) {
	p := dbgen.DeletedBoardsParams{OrgID: pgUUID(t.org), Viewer: pgUUID(viewer), Q: f.Q, Lim: int32(f.Limit + 1)} //nolint:gosec // the caller's limit is at most 200
	if f.After != nil {
		p.AfterAt = pgtype.Timestamptz{Time: f.After.At, Valid: true}
		p.AfterID = pgUUID(f.After.ID)
	}
	rows, err := t.q.DeletedBoards(ctx, p)
	if err != nil {
		return nil, nil, fmt.Errorf("store: deleted boards: %w", err)
	}
	var next *core.DeletedBoardCursor
	if len(rows) > f.Limit {
		rows = rows[:f.Limit]
		last := rows[f.Limit-1]
		next = &core.DeletedBoardCursor{At: last.DeletedAt.Time, ID: uuid.UUID(last.ID.Bytes)}
	}
	out := make([]core.DeletedBoard, 0, len(rows))
	var who []*core.Actor
	for _, r := range rows {
		b := core.DeletedBoard{UID: r.Uid, Title: r.Title, BoardPlace: core.BoardPlace{Folder: r.Folder, Titles: r.Place, Personal: r.Personal},
			FolderGone: r.FolderGone, Private: r.Private, LinkTaken: r.LinkTaken, DeletedAt: r.DeletedAt.Time}
		if r.OpensUid != "" {
			b.LinkOpens = &core.BoardRef{UID: r.OpensUid, Title: r.OpensTitle}
		}
		if r.AuthorKind.Valid {
			by := actorOf(r.AuthorKind.String, r.AuthorID)
			b.DeletedBy = &by
			who = append(who, b.DeletedBy)
		}
		out = append(out, b)
	}
	return out, next, t.NameActors(ctx, who...)
}

// FolderTitles is the titles on the way to a folder that the viewer may see, none for the top of an area.
func (t *OrgTx) FolderTitles(ctx context.Context, viewer, folder uuid.UUID) ([]string, error) {
	out, err := t.q.FolderTitles(ctx, dbgen.FolderTitlesParams{OrgID: pgUUID(t.org), Viewer: pgUUID(viewer), ID: pgUUID(folder)})
	return out, folderErr("folder titles", err)
}

// LastReturn is whether coming back was the last that happened to a live board that HistoryBoard gave, as far as the viewer may know, and whether it has
// another uid than at its last deletion.
func (t *OrgTx) LastReturn(ctx context.Context, viewer uuid.UUID, b HistoryBoard) (returned, linkTaken bool, err error) {
	r, err := t.q.LastReturn(ctx, dbgen.LastReturnParams{OrgID: pgUUID(t.org), Viewer: pgUUID(viewer), Board: pgUUID(b.ID), Uid: b.UID})
	if err != nil {
		return false, false, fmt.Errorf("store: last return: %w", err)
	}
	return r.Returned, r.LinkTaken, nil
}

// LockDeletedBoard holds the row of a deleted board until COMMIT, or returns core.ErrNotFound when it isn't deleted any more.
func (t *OrgTx) LockDeletedBoard(ctx context.Context, id uuid.UUID) error {
	if _, err := t.q.LockDeletedBoard(ctx, dbgen.LockDeletedBoardParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return notFound("lock deleted board", err)
	}
	return nil
}

// ReturnBoard makes a deleted board live in a folder, both of which the transaction holds, and returns its new ETag.
func (t *OrgTx) ReturnBoard(ctx context.Context, id, folder uuid.UUID) (int64, error) {
	etag, err := t.q.ReturnBoard(ctx, dbgen.ReturnBoardParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Folder: pgUUID(folder)})
	if err != nil {
		return 0, fmt.Errorf("store: return board: %w", err)
	}
	return etag, nil
}
