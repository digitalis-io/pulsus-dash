package incidents

import (
	"context"
	"fmt"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// defaultLimit is the history's limit when the query names none.
const defaultLimit = 1000

// Source is the production core.IncidentSource (§4.3): the incidents the grouper wrote, read in
// one snapshot transaction under the request organisation's row-level security.
type Source struct {
	db *store.Db
}

var _ core.IncidentSource = (*Source)(nil)

// NewSource returns the source over db.
func NewSource(db *store.Db) *Source { return &Source{db: db} }

// History implements core.IncidentSource. No entity answers available and empty without a read.
// The history is unavailable while the grouper is marked failed, and for a window starting before
// its gap (the outbox prune passed its cursor, §4.4). Otherwise it is the incidents with a member
// on one of q.Entities overlapping [FromMs, ToMs] (both inclusive), at most q.Limit (≤ 0: 1000),
// Truncated when more matched; each with its sorted entities and no end while open.
func (s *Source) History(ctx context.Context, rc *core.RequestCtx, q core.IncidentQuery) (core.IncidentHistory, error) {
	if len(q.Entities) == 0 {
		return core.IncidentHistory{Available: true}, nil
	}
	limit := q.Limit
	if limit <= 0 {
		limit = defaultLimit
	}
	from, to := time.UnixMilli(q.FromMs), time.UnixMilli(q.ToMs)
	var out core.IncidentHistory
	err := s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		h, err := tx.GrouperHealth(ctx)
		if err != nil {
			return err
		}
		if h.FailedAt != nil || (h.GapUntil != nil && h.GapUntil.After(from)) {
			return nil
		}
		rows, err := tx.IncidentHistory(ctx, q.Entities, from, to, limit+1)
		if err != nil {
			return err
		}
		out = core.IncidentHistory{Available: true, Truncated: len(rows) > limit, Items: make([]core.Incident, 0, min(len(rows), limit))}
		for _, r := range rows[:min(len(rows), limit)] {
			it := core.Incident{ID: r.ID.String(), StartMs: r.OpenedAt.UnixMilli(), Entities: r.Entities}
			if r.ResolvedAt != nil {
				end := r.ResolvedAt.UnixMilli()
				it.EndMs = &end
			}
			if it.Entities == nil {
				it.Entities = []string{}
			}
			out.Items = append(out.Items, it)
		}
		return nil
	})
	if err != nil {
		return core.IncidentHistory{}, fmt.Errorf("incidents: history: %w", err)
	}
	return out, nil
}
