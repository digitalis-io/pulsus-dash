package leader

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Writer writes fenced by one term's token (T16-006). It is made per term and bound to that
// term's fence and context; it never reads the lease's current fence, so a pass that outlives its
// term can never write with a newer term's token.
type Writer struct {
	fence core.Fence
	ctx   context.Context
	db    FencedDB
	lease *lease.Lease
	org   core.OrgID
}

// Fence returns the term's fence.
func (w *Writer) Fence() core.Fence { return w.fence }

// Org returns the bootstrap organisation (D12).
func (w *Writer) Org() core.OrgID { return w.org }

// Write runs fn in a fenced transaction for org. After the term ended it returns ErrNotLeader
// without touching the database; the term's end also cancels a write in flight. A failed guard
// returns core.ErrFenced and steps the term down.
func (w *Writer) Write(ctx context.Context, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error {
	if w.ctx.Err() != nil {
		return ErrNotLeader
	}
	wctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(w.ctx, cancel)
	defer stop()
	err := w.db.FencedTx(wctx, org, w.fence, fn)
	if errors.Is(err, core.ErrFenced) {
		w.lease.RejectedWrite(w.fence)
	}
	return err
}

// MarkProgress reports scheduler progress to the term's lease (ADR-0084): the evaluator calls it
// after each committed chunk of ordinary rule ticks and after a confirmed idle. It does nothing on
// a nil Writer, without a lease, or after the term ended.
func (w *Writer) MarkProgress() {
	if w == nil || w.lease == nil || w.ctx == nil || w.ctx.Err() != nil {
		return
	}
	w.lease.Progress()
}
