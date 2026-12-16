package incidents

import (
	"context"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Test access to the fold's counters and the grouper's batch.

// FoldCounted is Fold that also returns the join candidates scored and the merge-set candidates
// examined.
func FoldCounted(s *State, evs []Event, hops Hops, newID func() uuid.UUID) (stamps []Stamp, scored, unitSeen int) {
	f := fold(context.Background(), s, evs, hops, newID, false)
	return f.stamps, f.scored, f.unitSeen
}

// FoldScan is Fold with SameEntity that scans the whole state for every candidate set (join,
// the result's incident and the merge set): the brute-force reference of the indexed fold.
func FoldScan(s *State, evs []Event, newID func() uuid.UUID) []Stamp {
	return fold(context.Background(), s, evs, nil, newID, true).stamps
}

// Batch is the organisation's current visit batch.
func (g *Grouper) Batch(org core.OrgID) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.batchOf(org)
}
