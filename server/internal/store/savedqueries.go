package store

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// SavedQueryRow is a saved query that the viewer may see. Personal is in the viewer's own area.
type SavedQueryRow struct {
	ID         uuid.UUID
	UID, Title string
	Personal   bool
	Spec       []byte
	ETag       int64
	UpdatedAt  time.Time
	UpdatedBy  core.Actor
}

// Area is the area that the query is in.
func (r SavedQueryRow) Area() core.SavedQueryArea { return savedQueryArea(r.Personal) }

func savedQueryArea(personal bool) core.SavedQueryArea {
	if personal {
		return core.SavedQueryPersonal
	}
	return core.SavedQueryShared
}

// SavedQueryWrite is what a create and a change write. Owner is uuid.Nil for Shared. Spec is nil in a change that leaves the stored one.
type SavedQueryWrite struct {
	ID    uuid.UUID
	Owner uuid.UUID
	Title string
	Spec  []byte
	By    core.Actor
}

func savedQueryErr(op string, err error) error {
	if err != nil {
		return fmt.Errorf("store: %s: %w", op, err)
	}
	return nil
}

// InsertSavedQuery inserts a query, made by w.By; false, writing nothing, when the uid is taken in the organisation.
func (t *OrgTx) InsertSavedQuery(ctx context.Context, uid, lang string, etag int64, w SavedQueryWrite) (bool, error) {
	n, err := t.q.InsertSavedQuery(ctx, dbgen.InsertSavedQueryParams{OrgID: pgUUID(t.org), ID: pgUUID(w.ID), Uid: uid, OwnerID: nullUUID(w.Owner),
		Title: w.Title, Lang: lang, Spec: w.Spec, Etag: etag, ByKind: string(w.By.Kind), ByID: nullUUID(w.By.ID)})
	return n == 1, savedQueryErr("insert saved query", err)
}

func (t *OrgTx) savedQueryRow(ctx context.Context, op string, r dbgen.SavedQueryByUIDRow, err error) (SavedQueryRow, error) {
	if err != nil {
		return SavedQueryRow{}, notFound(op, err)
	}
	out := SavedQueryRow{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Title: r.Title, Personal: r.Personal, Spec: r.Spec, ETag: r.Etag,
		UpdatedAt: r.UpdatedAt.Time, UpdatedBy: actorOf(r.UpdatedByKind, r.UpdatedBy)}
	return out, t.NameActors(ctx, &out.UpdatedBy)
}

// SavedQuery is the query with the uid, or core.ErrNotFound when none is or the viewer may not see it.
func (t *OrgTx) SavedQuery(ctx context.Context, viewer uuid.UUID, uid string) (SavedQueryRow, error) {
	r, err := t.q.SavedQueryByUID(ctx, dbgen.SavedQueryByUIDParams{OrgID: pgUUID(t.org), Uid: uid, Viewer: pgUUID(viewer)})
	return t.savedQueryRow(ctx, "saved query", r, err)
}

// LockSavedQuery is SavedQuery, held FOR UPDATE until COMMIT.
func (t *OrgTx) LockSavedQuery(ctx context.Context, viewer uuid.UUID, uid string) (SavedQueryRow, error) {
	r, err := t.q.LockSavedQuery(ctx, dbgen.LockSavedQueryParams{OrgID: pgUUID(t.org), Uid: uid, Viewer: pgUUID(viewer)})
	return t.savedQueryRow(ctx, "lock saved query", dbgen.SavedQueryByUIDRow(r), err)
}

// SavedQueries is what the viewer may see of a language, or of all for "", the last changed first.
func (t *OrgTx) SavedQueries(ctx context.Context, viewer uuid.UUID, lang string) ([]core.SavedQuerySummary, error) {
	rows, err := t.q.SavedQueries(ctx, dbgen.SavedQueriesParams{OrgID: pgUUID(t.org), Lang: lang, Viewer: pgUUID(viewer)})
	if err != nil {
		return nil, savedQueryErr("saved queries", err)
	}
	out := make([]core.SavedQuerySummary, len(rows))
	by := make([]*core.Actor, len(rows))
	for i, r := range rows {
		out[i] = core.SavedQuerySummary{UID: r.Uid, Title: r.Title, Area: savedQueryArea(r.Personal), ETag: r.Etag, UpdatedAt: r.UpdatedAt.Time,
			UpdatedBy: actorOf(r.UpdatedByKind, r.UpdatedBy), Lang: r.Lang, Text: r.Text, Queries: r.Queries}
		by[i] = &out[i].UpdatedBy
	}
	return out, t.NameActors(ctx, by...)
}

// UpdateSavedQuery writes w over the query w.ID, if the viewer may see it, or is core.ErrNotFound. Its ETag goes up by 1; who made it stays.
func (t *OrgTx) UpdateSavedQuery(ctx context.Context, viewer uuid.UUID, w SavedQueryWrite) error {
	n, err := t.q.UpdateSavedQuery(ctx, dbgen.UpdateSavedQueryParams{OrgID: pgUUID(t.org), ID: pgUUID(w.ID), Viewer: pgUUID(viewer), OwnerID: nullUUID(w.Owner),
		Title: w.Title, Spec: w.Spec, ByKind: string(w.By.Kind), ByID: nullUUID(w.By.ID)})
	if err == nil && n == 0 {
		return core.ErrNotFound
	}
	return savedQueryErr("update saved query", err)
}

// DeleteSavedQuery removes the query, if the viewer may see it, or is core.ErrNotFound.
func (t *OrgTx) DeleteSavedQuery(ctx context.Context, viewer, id uuid.UUID) error {
	n, err := t.q.DeleteSavedQuery(ctx, dbgen.DeleteSavedQueryParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Viewer: pgUUID(viewer)})
	if err == nil && n == 0 {
		return core.ErrNotFound
	}
	return savedQueryErr("delete saved query", err)
}

// CountSavedQueries is how many queries of all languages are in the viewer's own area, or in Shared.
func (t *OrgTx) CountSavedQueries(ctx context.Context, viewer uuid.UUID, area core.SavedQueryArea) (int64, error) {
	if area == core.SavedQueryShared {
		n, err := t.q.CountSharedSavedQueries(ctx, pgUUID(t.org))
		return n, savedQueryErr("count shared saved queries", err)
	}
	n, err := t.q.CountPersonalSavedQueries(ctx, dbgen.CountPersonalSavedQueriesParams{OrgID: pgUUID(t.org), Viewer: pgUUID(viewer)})
	return n, savedQueryErr("count personal saved queries", err)
}

// ShareLocalSavedQueries moves the personal queries of the local principal to Shared and returns how many. The owner's connection; the
// caller holds the tree lock.
func (t *OrgTx) ShareLocalSavedQueries(ctx context.Context) (int64, error) {
	n, err := t.q.ShareLocalSavedQueries(ctx, dbgen.ShareLocalSavedQueriesParams{OrgID: pgUUID(t.org), Local: pgUUID(core.LocalPrincipalID)})
	return n, savedQueryErr("share local saved queries", err)
}
