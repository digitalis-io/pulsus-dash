package store

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// LockImportKey holds the organisation's key until COMMIT, so that two imports of one source board at once run
// one after another. It is taken before any row.
func (t *OrgTx) LockImportKey(ctx context.Context, key string) error {
	if err := t.q.LockImportKey(ctx, dbgen.LockImportKeyParams{OrgID: pgUUID(t.org), Key: key}); err != nil {
		return fmt.Errorf("store: lock import key: %w", err)
	}
	return nil
}

// InsertBoardImport records the import that wrote a version.
func (t *OrgTx) InsertBoardImport(ctx context.Context, board uuid.UUID, version int64, i core.BoardImport) error {
	if version > 0 {
		return nil // to be written
	}
	err := t.q.InsertBoardImport(ctx, dbgen.InsertBoardImportParams{OrgID: pgUUID(t.org), BoardID: pgUUID(board), Version: version,
		SourceKey: i.Key, SourceHash: i.Hash[:], SourceName: i.Name, Converter: i.Converter, Report: i.Report})
	if err != nil {
		return fmt.Errorf("store: insert board import: %w", err)
	}
	return nil
}

// ImportedBoards is the live boards the viewer may see whose newest record has one of the keys, at most
// core.ImportBoardsMax by key and uid; personal nil for both areas.
func (t *OrgTx) ImportedBoards(ctx context.Context, viewer uuid.UUID, keys []string, personal *bool) ([]core.ImportedBoard, error) {
	area := pgtype.Bool{}
	if personal != nil {
		area = pgtype.Bool{Bool: *personal, Valid: true}
	}
	rows, err := t.q.ImportedBoards(ctx, dbgen.ImportedBoardsParams{OrgID: pgUUID(t.org), Viewer: pgUUID(viewer), Keys: keys, Personal: area})
	if err != nil {
		return nil, fmt.Errorf("store: imported boards: %w", err)
	}
	out := make([]core.ImportedBoard, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.ImportedBoard{Key: r.SourceKey, Hash: r.SourceHash, Converter: r.Converter, UID: r.Uid, Title: r.Title,
			Folder: r.Folder, ETag: r.Etag, Edited: r.HeadVersion != r.Version})
	}
	return out, nil
}

// BoardImport is the newest record of a live board the viewer may see, or core.ErrNotFound; its report is {}
// unless asked for.
func (t *OrgTx) BoardImport(ctx context.Context, viewer uuid.UUID, uid string, report bool) (core.ImportRecord, error) {
	r, err := t.q.BoardImport(ctx, dbgen.BoardImportParams{OrgID: pgUUID(t.org), Uid: uid, Viewer: pgUUID(viewer), WithReport: report})
	if err != nil {
		return core.ImportRecord{}, notFound("board import", err)
	}
	return core.ImportRecord{Version: r.Version, Name: r.SourceName, Converter: r.Converter, CreatedAt: r.CreatedAt.Time, Report: r.Report}, nil
}
