package leader

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Writer writes fenced by one term's token.
type Writer struct {
	fence core.Fence
	ctx   context.Context
	db    FencedDB
	lease *lease.Lease
	org   core.OrgID
}

// Fence returns the term's fence.
func (w *Writer) Fence() core.Fence { return w.fence }

// Org returns the bootstrap organisation.
func (w *Writer) Org() core.OrgID { return w.org }

// Write runs fn in a fenced transaction.
func (w *Writer) Write(ctx context.Context, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error {
	return ErrNotLeader
}
