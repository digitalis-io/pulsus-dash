package leader

import (
	"context"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Test access to the yield watcher (package leader_test).

// Yielder is the lease's Yield as the watcher calls it.
type Yielder = yielder

// Watch runs the yield watcher of term f with y in place of the lease.
func (c *Candidate) Watch(ctx context.Context, f core.Fence, y Yielder) { c.watch(ctx, f, y) }

// LastYield is the time of this process's last accepted yield (zero: none).
func (c *Candidate) LastYield() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.lastYield
}
