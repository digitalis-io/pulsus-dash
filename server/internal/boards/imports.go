package boards

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Imported boards (#888, SRF-025): a create and a save that also record where the board came from, in the
// transaction of its version. The conversion is the client's; the spec goes through the same validator as any.

var _ core.BoardImports = (*Service)(nil)

// ImportBoard implements core.BoardImports.
func (s *Service) ImportBoard(ctx context.Context, rc *core.RequestCtx, raw []byte, in string, i core.BoardImport) (core.Board, error) {
	return s.create(ctx, rc, raw, in, i.UID, &i)
}

// ReplaceImport implements core.BoardImports.
func (s *Service) ReplaceImport(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64, raw []byte, message string, i core.BoardImport) (core.SaveResult, error) {
	return s.save(ctx, rc, uid, ifMatch, raw, message, saveAs{imported: &i})
}

// sourceOf is the source of a version: 'import' or 'ui'.
func sourceOf(i *core.BoardImport) string {
	if i != nil {
		return "import"
	}
	return "ui"
}

// unimported refuses a create of a key that has a board in the area already, by the rule of the lookup: a
// board the lookup hides is not told here either. The caller holds the key's lock.
func (s *Service) unimported(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, i *core.BoardImport, personal bool) error {
	if i == nil || i.Again {
		return nil
	}
	have, err := tx.ImportedBoards(ctx, rc.Actor.Viewer(), []string{i.Key}, &personal)
	if err != nil {
		return err
	}
	if len(have) > 0 {
		return &core.ImportedError{UID: have[0].UID}
	}
	return nil
}

// replaceable refuses a replace of a board whose newest record has another key, or whose head is not that
// record's version. The caller holds the board's row.
func (s *Service) replaceable(ctx context.Context, tx *store.OrgTx, rc *core.RequestCtx, head store.BoardHead, key string) error {
	r, err := tx.BoardImport(ctx, rc.Actor.Viewer(), head.UID, false)
	switch {
	case err != nil && !errors.Is(err, core.ErrNotFound):
		return err
	case err == nil && r.Key != key:
		return &core.ImportKeyError{}
	case err == nil && r.Version == head.Version:
		return nil
	}
	cur, err := s.toBoard(head)
	if err != nil {
		return err
	}
	return &core.ImportEditedError{Current: cur}
}

// LookupImports implements core.BoardImports.
func (s *Service) LookupImports(ctx context.Context, rc *core.RequestCtx, keys []string) ([]core.ImportedBoard, error) {
	var out []core.ImportedBoard
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, err = tx.ImportedBoards(ctx, rc.Actor.Viewer(), keys, nil)
		return err
	})
	return out, err
}

// ImportReport implements core.BoardImports.
func (s *Service) ImportReport(ctx context.Context, rc *core.RequestCtx, uid string) (core.ImportRecord, error) {
	var out core.ImportRecord
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, err = tx.BoardImport(ctx, rc.Actor.Viewer(), uid, true)
		return err
	})
	return out, err
}
