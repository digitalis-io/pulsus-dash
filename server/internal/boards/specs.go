package boards

import (
	"context"
	"errors"
	"slices"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// versionSpecs is where the specs of versions come from, whatever shows, compares or restores them (T11-030). The caller has seen that whoever asks
// may see their rows, and is in no transaction: a source may be slow, or away (core.ErrVersionsAway). A version missing in the answer has no spec any more.
type versionSpecs interface {
	Read(ctx context.Context, rc *core.RequestCtx, board uuid.UUID, versions []int64) (map[int64]store.StoredSpec, error)
}

// dbSpecs reads them from the database.
type dbSpecs struct{ db *store.Db }

// Read implements versionSpecs. A version always has its spec here, so one that is missing went out of sight since its row was read, with its board.
func (d dbSpecs) Read(ctx context.Context, rc *core.RequestCtx, board uuid.UUID, versions []int64) (out map[int64]store.StoredSpec, err error) {
	err = d.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		if out, err = tx.BoardVersionSpecs(ctx, rc.Actor.Viewer(), board, versions); err != nil {
			return err
		}
		if slices.ContainsFunc(versions, func(n int64) bool { _, ok := out[n]; return !ok }) {
			return core.ErrNotFound
		}
		return nil
	})
	return out, err
}

// decode is a stored spec as a board, or why it isn't one that this server can read.
func (s *Service) decode(st store.StoredSpec, ok bool) (spec.Board, string, error) {
	if !ok {
		return spec.Board{}, core.UnreadableGone, nil
	}
	b, err := spec.DecodeBoardUpTo(st.Spec, st.SchemaVersion, s.schemaMax)
	var ve *spec.ValidationError
	switch {
	case errors.Is(err, spec.ErrSchemaTooNew):
		return spec.Board{}, core.UnreadableNewer, nil
	case errors.As(err, &ve), errors.Is(err, spec.ErrSchemaVersion):
		return spec.Board{}, core.UnreadableInvalid, nil
	}
	return b, "", err
}
