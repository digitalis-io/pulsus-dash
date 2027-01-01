package boards

import (
	"context"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// storedSpec is the spec of a version as it is stored.
type storedSpec struct {
	Spec          []byte
	SchemaVersion int64
}

// versionSpecs is where the specs of versions come from, whatever shows, compares or restores them (T11-030). The caller has seen that whoever asks
// may see their rows, and is in no transaction: a source may be slow, or away (core.ErrVersionsAway). A version missing in the answer has no spec any more.
type versionSpecs interface {
	Read(ctx context.Context, rc *core.RequestCtx, board uuid.UUID, versions []int64) (map[int64]storedSpec, error)
}

// dbSpecs reads them from the database.
type dbSpecs struct{ db *store.Db }

// Read implements versionSpecs.
func (d dbSpecs) Read(context.Context, *core.RequestCtx, uuid.UUID, []int64) (map[int64]storedSpec, error) {
	return nil, errTODO
}
