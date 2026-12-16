package leader

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Partition is this process's PulsusDB health (pdbsource.Health).
type Partition interface {
	Partitioned() (since time.Time, gen uint64, ok bool)
	Still(gen uint64) bool
}

// PeersDB reads the live, unwedged members with a fresh PulsusDB answer (store.Db).
type PeersDB interface {
	ReachablePeers(ctx context.Context, self uuid.UUID, live, fresh time.Duration) ([]uuid.UUID, error)
}

// YieldParams are the yield watcher's timings: zero fields are 5 s, 5 min, 15 s and 30 s.
type YieldParams struct{ Every, MinGap, Live, Fresh time.Duration }

// yielder is the lease's Yield (lease.Lease); the watcher's tests replace it.
type yielder interface {
	Yield(f core.Fence, still func() bool) bool
}

// watch is the yield watcher of term f (#593 §4.4).
func (c *Candidate) watch(ctx context.Context, f core.Fence, y yielder) { <-ctx.Done() }
