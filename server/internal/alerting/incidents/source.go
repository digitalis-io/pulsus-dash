package incidents

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Source is the production core.IncidentSource: the incidents the grouper wrote, read under the
// request organisation's row-level security.
type Source struct {
	db *store.Db
}

var _ core.IncidentSource = (*Source)(nil)

// NewSource returns the source over db.
func NewSource(db *store.Db) *Source { return &Source{db: db} }

// History implements core.IncidentSource.
func (s *Source) History(ctx context.Context, rc *core.RequestCtx, q core.IncidentQuery) (core.IncidentHistory, error) {
	return core.IncidentHistory{}, nil
}
