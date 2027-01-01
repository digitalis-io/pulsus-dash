package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// listBoardsMax is the most boards ListBoards returns; one more row is read to report truncation.
const listBoardsMax = 1000

// listStarredMax is the most boards ListStarred returns; the query reads one more.
const listStarredMax = 200

// recentMax bounds ListRecent's limit (the Recent list keeps 200 rows per user).
const recentMax = 200

// The repair's own limits (T24-029): a statement or lock wait past them fails the repair, never
// the list.
const (
	repairStatementTimeout = "2s"
	repairLockTimeout      = "500ms"
)

// BoardHead is a board's head row joined with its head version.
type BoardHead struct {
	ID                           uuid.UUID
	UID, Title                   string
	Version, ETag, SchemaVersion int64
	Spec, ContentHash            []byte
	UpdatedAt                    time.Time
	Author                       core.Actor
}

// NewBoardVersion is one immutable board version. Source is 'ui' when empty. Changes is spec.ChangeList.Encode's since the version before, nil for the
// first, and RestoredFrom the version that was restored, 0 for none. Whether it is private the database says.
type NewBoardVersion struct {
	BoardID                uuid.UUID
	Version, SchemaVersion int64
	Spec, ContentHash      []byte
	Author                 core.Actor
	Message, Source        string
	Changes                []byte
	RestoredFrom           int64
}

// notFound maps pgx.ErrNoRows to core.ErrNotFound and wraps any other error.
func notFound(op string, err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return core.ErrNotFound
	}
	return fmt.Errorf("store: %s: %w", op, err)
}

func nullUUID(u uuid.UUID) pgtype.UUID { return pgtype.UUID{Bytes: u, Valid: u != uuid.Nil} }

func actorOf(kind string, id pgtype.UUID) core.Actor {
	a := core.Actor{Kind: core.ActorKind(kind)}
	if id.Valid {
		a.ID = uuid.UUID(id.Bytes)
	}
	return a
}

// EnsureRootFolder creates the organisation's root folder (uid root, path /) unless it exists,
// and returns its id.
func (t *OrgTx) EnsureRootFolder(ctx context.Context) (uuid.UUID, error) {
	id, err := core.NewID()
	if err != nil {
		return uuid.UUID{}, fmt.Errorf("store: new folder id: %w", err)
	}
	if err := t.q.EnsureRootFolder(ctx, dbgen.EnsureRootFolderParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return uuid.UUID{}, fmt.Errorf("store: ensure root folder: %w", err)
	}
	got, err := t.q.RootFolderID(ctx, pgUUID(t.org))
	if err != nil {
		return uuid.UUID{}, fmt.Errorf("store: root folder: %w", err)
	}
	return uuid.UUID(got.Bytes), nil
}

// tagsParam is tags as the NOT NULL text[] parameter: pgx sends a nil slice as NULL.
func tagsParam(tags []string) []string {
	if tags == nil {
		return []string{}
	}
	return tags
}

// InsertBoard inserts a board head at version 1 and the given ETag with its tags cache fresh. It returns
// false, writing nothing, when the uid is taken in the organisation.
func (t *OrgTx) InsertBoard(ctx context.Context, id uuid.UUID, uid string, folder uuid.UUID, title string, tags []string, etag int64) (bool, error) {
	_, err := t.q.InsertBoard(ctx, dbgen.InsertBoardParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Uid: uid, FolderID: pgUUID(folder), Title: title, Tags: tagsParam(tags), Etag: etag})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("store: insert board: %w", err)
	}
	return true, nil
}

// UIDHolder is the board that has a uid, as a create that asks for the uid sees it.
type UIDHolder struct {
	ID                uuid.UUID
	Deleted, Personal bool
}

// BoardOfUID is the board with the uid, deleted or not, or core.ErrNotFound when none is or the viewer may not see it.
func (t *OrgTx) BoardOfUID(ctx context.Context, viewer uuid.UUID, uid string) (UIDHolder, error) {
	r, err := t.q.BoardOfUID(ctx, dbgen.BoardOfUIDParams{OrgID: pgUUID(t.org), Uid: uid, Viewer: pgUUID(viewer)})
	if err != nil {
		return UIDHolder{}, notFound("board of uid", err)
	}
	return UIDHolder{ID: uuid.UUID(r.ID.Bytes), Deleted: r.Deleted, Personal: r.Personal}, nil
}

// FreedBoard is a deleted board that gave its uid up: the uid it has now, its last ETag, and whether its delete marked the links to it
// (not before migration 52).
type FreedBoard struct {
	UID       string
	ETag      int64
	LinksGone bool
}

// FreeBoardUID gives the deleted board id another uid, so that uid can be inserted; core.ErrNotFound when it no longer has it.
func (t *OrgTx) FreeBoardUID(ctx context.Context, id uuid.UUID, uid, newUID string) (FreedBoard, error) {
	r, err := t.q.FreeBoardUID(ctx, dbgen.FreeBoardUIDParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Uid: uid, NewUid: newUID})
	if err != nil {
		return FreedBoard{}, notFound("free board uid", err)
	}
	return FreedBoard{UID: newUID, ETag: r.Etag, LinksGone: r.LinksGone}, nil
}

// sourceBy is a version's source: what was said, else 'api' for one written with a token and 'ui' for the pages.
func sourceBy(source string, by core.Actor) string {
	switch {
	case source != "" && source != "ui":
		return source
	case by.Token != uuid.Nil:
		return "api"
	}
	return "ui"
}

// InsertBoardVersion appends an immutable version (T11-006).
func (t *OrgTx) InsertBoardVersion(ctx context.Context, v NewBoardVersion) error {
	v.Source = sourceBy(v.Source, v.Author)
	err := t.q.InsertBoardVersion(ctx, dbgen.InsertBoardVersionParams{
		OrgID: pgUUID(t.org), BoardID: pgUUID(v.BoardID), Version: v.Version, Spec: v.Spec,
		SchemaVersion: v.SchemaVersion, ContentHash: v.ContentHash, AuthorKind: string(v.Author.Kind),
		Source: v.Source, AuthorID: nullUUID(v.Author.ID), Message: nullText(v.Message),
		Changes: v.Changes, RestoredFrom: pgtype.Int8{Int64: v.RestoredFrom, Valid: v.RestoredFrom != 0},
	})
	if err != nil {
		return fmt.Errorf("store: insert board version: %w", err)
	}
	return nil
}

// LockedBoard is a live board whose head row the transaction holds, and the folder it is in: Folder is
// core.PersonalFolder for the top level of the viewer's own area.
type LockedBoard struct {
	ID, FolderID uuid.UUID
	ETag         int64
	Folder       string
	Personal     bool
}

// LockBoard locks the head row (FOR UPDATE) of a live board the viewer may see, or returns
// core.ErrNotFound. It looks before the lock, so that nobody waits on a board they may not see, and again
// after it, since the board may have gone to another area while this waited.
func (t *OrgTx) LockBoard(ctx context.Context, viewer uuid.UUID, uid string) (LockedBoard, error) {
	id, err := t.BoardID(ctx, viewer, uid)
	if err != nil {
		return LockedBoard{}, err
	}
	r, err := t.q.LockBoardRow(ctx, dbgen.LockBoardRowParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if err != nil {
		return LockedBoard{}, notFound("lock board", err)
	}
	f, err := t.q.BoardFolder(ctx, dbgen.BoardFolderParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Viewer: pgUUID(viewer)})
	if err != nil {
		return LockedBoard{}, notFound("lock board: folder", err)
	}
	return LockedBoard{ID: id, FolderID: uuid.UUID(f.FolderID.Bytes), ETag: r.Etag, Folder: f.Uid, Personal: f.Personal}, nil
}

// SharedBoardID is the id of a live board in Shared, or core.ErrNotFound: for alerting, where a personal
// board is a missing one for its owner too (ALR-101).
func (t *OrgTx) SharedBoardID(ctx context.Context, uid string) (uuid.UUID, error) {
	id, err := t.q.SharedBoardID(ctx, dbgen.SharedBoardIDParams{OrgID: pgUUID(t.org), Uid: uid})
	if err != nil {
		return uuid.UUID{}, notFound("shared board id", err)
	}
	return uuid.UUID(id.Bytes), nil
}

// SharedQueries are the texts in a language (promql or logql) of the live boards in Shared, those used most first (SharedBoardQueries).
func (t *OrgTx) SharedQueries(ctx context.Context, lang string) ([]core.BoardQuery, error) {
	rows, err := t.q.SharedBoardQueries(ctx, dbgen.SharedBoardQueriesParams{OrgID: pgUUID(t.org), Lang: lang})
	if err != nil {
		return nil, fmt.Errorf("store: shared board queries: %w", err)
	}
	out := make([]core.BoardQuery, len(rows))
	for i, r := range rows {
		out[i] = core.BoardQuery{Text: r.Text, Uses: r.Uses}
	}
	return out, nil
}

// LockSharedBoard is LockBoard for a board in Shared; it returns its id.
func (t *OrgTx) LockSharedBoard(ctx context.Context, uid string) (uuid.UUID, error) {
	id, err := t.SharedBoardID(ctx, uid)
	if err != nil {
		return uuid.UUID{}, err
	}
	if _, err := t.q.LockBoardRow(ctx, dbgen.LockBoardRowParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return uuid.UUID{}, notFound("lock shared board", err)
	}
	return t.SharedBoardID(ctx, uid)
}

// BoardHead reads the head of a live board the viewer may see with its head version, or
// core.ErrNotFound.
func (t *OrgTx) BoardHead(ctx context.Context, viewer uuid.UUID, uid string) (BoardHead, error) {
	r, err := t.q.GetBoardHead(ctx, dbgen.GetBoardHeadParams{OrgID: pgUUID(t.org), Uid: uid, Viewer: pgUUID(viewer)})
	if err != nil {
		return BoardHead{}, notFound("board head", err)
	}
	h := BoardHead{
		ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Title: r.Title, Version: r.HeadVersion, ETag: r.Etag,
		SchemaVersion: r.SchemaVersion, Spec: r.Spec, ContentHash: r.ContentHash,
		UpdatedAt: r.CreatedAt.Time, Author: actorOf(r.AuthorKind, r.AuthorID),
	}
	return h, t.NameActors(ctx, &h.Author)
}

// MoveBoardHead points the board at version, sets its title and its tags cache (fresh at version)
// and increments its ETag.
func (t *OrgTx) MoveBoardHead(ctx context.Context, id uuid.UUID, version int64, title string, tags []string) error {
	if err := t.q.MoveBoardHead(ctx, dbgen.MoveBoardHeadParams{OrgID: pgUUID(t.org), ID: pgUUID(id), HeadVersion: version, Title: title, Tags: tagsParam(tags)}); err != nil {
		return fmt.Errorf("store: move board head: %w", err)
	}
	return nil
}

// SoftDeleteBoard marks the board deleted and increments its ETag; its versions are kept. The caller marks the links to it next
// (MarkGoneLinks) and writes the event of the deletion.
func (t *OrgTx) SoftDeleteBoard(ctx context.Context, id, event uuid.UUID) error {
	if err := t.q.SoftDeleteBoard(ctx, dbgen.SoftDeleteBoardParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Event: pgUUID(event)}); err != nil {
		return fmt.Errorf("store: delete board: %w", err)
	}
	return nil
}

// RepairBoardTags refreshes at most 200 stale tags cache rows of the organisation from their head
// specs (T24-029) and returns how many it refreshed. It first sets this transaction's statement
// timeout to 2 s and lock timeout to 500 ms. Rows a save holds are skipped (SKIP LOCKED). It writes
// no audit event and leaves ETags unchanged.
func (t *OrgTx) RepairBoardTags(ctx context.Context) (int64, error) {
	if _, err := t.tx.Exec(ctx, "SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $2, true)",
		repairStatementTimeout, repairLockTimeout); err != nil {
		return 0, fmt.Errorf("store: repair board tags: timeouts: %w", err)
	}
	n, err := t.q.RepairBoardTags(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: repair board tags: %w", err)
	}
	return n, nil
}

// ListBoards returns at most 1000 live boards the viewer may see and that match f, most recently updated
// first, whether more matched, and how many boards the viewer may see have a stale tags cache, all from one
// statement (T24-029). A stale row has TagsFresh false and no tags. Items is never nil.
func (t *OrgTx) ListBoards(ctx context.Context, viewer uuid.UUID, f core.BoardFilter) ([]core.BoardSummary, bool, int64, error) {
	rows, err := t.q.ListBoards(ctx, dbgen.ListBoardsParams{OrgID: pgUUID(t.org), Q: f.Q, Tag: f.Tag, Viewer: pgUUID(viewer)})
	if err != nil {
		return nil, false, 0, fmt.Errorf("store: list boards: %w", err)
	}
	out := []core.BoardSummary{}
	if len(rows) == 0 {
		// The statement always returns at least the sentinel row; treat none as an empty list.
		return out, false, 0, nil
	}
	stale := rows[0].TagsStale
	if !rows[0].Found {
		return out, false, stale, nil
	}
	truncated := len(rows) > listBoardsMax
	if truncated {
		rows = rows[:listBoardsMax]
	}
	out = make([]core.BoardSummary, 0, len(rows))
	for _, r := range rows {
		s := core.BoardSummary{UID: r.Uid, Title: r.Title, Version: r.HeadVersion,
			UpdatedAt: r.CreatedAt.Time, UpdatedBy: actorOf(r.AuthorKind, r.AuthorID), TagsFresh: r.Fresh, Personal: r.Personal}
		if r.Fresh {
			s.Tags = tagsParam(r.Tags)
		}
		out = append(out, s)
	}
	authors := make([]*core.Actor, len(out))
	for i := range out {
		authors[i] = &out[i].UpdatedBy
	}
	return out, truncated, stale, t.NameActors(ctx, authors...)
}

// BoardID returns the id of a live board the viewer may see, or core.ErrNotFound.
func (t *OrgTx) BoardID(ctx context.Context, viewer uuid.UUID, uid string) (uuid.UUID, error) {
	id, err := t.q.BoardIDByUID(ctx, dbgen.BoardIDByUIDParams{OrgID: pgUUID(t.org), Uid: uid, Viewer: pgUUID(viewer)})
	if err != nil {
		return uuid.UUID{}, notFound("board id", err)
	}
	return uuid.UUID(id.Bytes), nil
}

// Star stars the board for user; starring twice is a no-op.
func (t *OrgTx) Star(ctx context.Context, user, board uuid.UUID) error {
	if err := t.q.Star(ctx, dbgen.StarParams{OrgID: pgUUID(t.org), UserID: pgUUID(user), ObjectID: pgUUID(board)}); err != nil {
		return fmt.Errorf("store: star: %w", err)
	}
	return nil
}

// Unstar removes the star; unstarring a board that is not starred is a no-op.
func (t *OrgTx) Unstar(ctx context.Context, user, board uuid.UUID) error {
	if err := t.q.Unstar(ctx, dbgen.UnstarParams{OrgID: pgUUID(t.org), UserID: pgUUID(user), ObjectID: pgUUID(board)}); err != nil {
		return fmt.Errorf("store: unstar: %w", err)
	}
	return nil
}

// ListStarred returns at most 200 live boards the user starred and may see, ordered by title, and whether
// more exist.
func (t *OrgTx) ListStarred(ctx context.Context, user uuid.UUID) ([]core.BoardRef, bool, error) {
	rows, err := t.q.ListStarred(ctx, dbgen.ListStarredParams{OrgID: pgUUID(t.org), Viewer: pgUUID(user)})
	if err != nil {
		return nil, false, fmt.Errorf("store: list starred: %w", err)
	}
	more := len(rows) > listStarredMax
	if more {
		rows = rows[:listStarredMax]
	}
	out := make([]core.BoardRef, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.BoardRef{UID: r.Uid, Title: r.Title, Personal: r.Personal})
	}
	return out, more, nil
}

// RecordView records that user viewed the board at `at` (the client's navigation time, clamped to
// now() − 1 day … now() + 5 min; nil: now()), keeping the greater of the stored and the new time,
// and keeps the user's 200 most recent views (T11 §4.3, plan #61 Part C §3.9). A
// transaction-scoped advisory lock on (org, user) serialises concurrent views, so that each trim
// sees the other's insert and the limit holds, and a view whose time equals another's sorts after
// the write it follows.
func (t *OrgTx) RecordView(ctx context.Context, user, board uuid.UUID, at *time.Time) error {
	if err := t.q.RecentLock(ctx, dbgen.RecentLockParams{OrgID: pgUUID(t.org), UserID: pgUUID(user)}); err != nil {
		return fmt.Errorf("store: recent lock: %w", err)
	}
	var stamp pgtype.Timestamptz
	if at != nil {
		stamp = pgtype.Timestamptz{Time: *at, Valid: true}
	}
	if err := t.q.UpsertRecent(ctx, dbgen.UpsertRecentParams{OrgID: pgUUID(t.org), UserID: pgUUID(user), ID: pgUUID(board), At: stamp}); err != nil {
		return fmt.Errorf("store: record view: %w", err)
	}
	if err := t.q.TrimRecent(ctx, dbgen.TrimRecentParams{OrgID: pgUUID(t.org), UserID: pgUUID(user)}); err != nil {
		return fmt.Errorf("store: trim recent: %w", err)
	}
	return nil
}

// ListRecent returns at most limit live boards the user viewed and may see, most recent first, and whether
// more exist (one more row is read).
func (t *OrgTx) ListRecent(ctx context.Context, user uuid.UUID, limit int) ([]core.BoardRef, bool, error) {
	limit = min(max(limit, 0), recentMax)
	rows, err := t.q.ListRecent(ctx, dbgen.ListRecentParams{OrgID: pgUUID(t.org), Viewer: pgUUID(user), Lim: int32(limit + 1)}) //nolint:gosec // clamped to 1…201
	if err != nil {
		return nil, false, fmt.Errorf("store: list recent: %w", err)
	}
	more := len(rows) > limit
	if more {
		rows = rows[:limit]
	}
	out := make([]core.BoardRef, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.BoardRef{UID: r.Uid, Title: r.Title, Personal: r.Personal})
	}
	return out, more, nil
}
