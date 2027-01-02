package auditlog

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// copyCountedAhead is how far the entries that wait are counted for an answer.
const copyCountedAhead = 1000

// AuditCopy implements core.AuditLog, from what the cursor keeps for all servers. Before the first look of a server there is none.
func (s *Service) AuditCopy(ctx context.Context, rc *core.RequestCtx) (core.AuditCopy, error) {
	out := core.AuditCopy{On: s.CopyOn}
	err := s.read(ctx, rc, func(ctx context.Context, tx *store.OrgTx) error { // also when it is off: the read is what finds a caller who has no session
		if !s.CopyOn {
			return nil
		}
		st, err := tx.AuditCopyState(ctx)
		if errors.Is(err, core.ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		if st.Last.After(st.Started) { // else it is the entry after which it began, which was never sent
			out.To = st.Last
		}
		out.Since, out.Skipped = st.Oldest, st.Skipped
		if !st.FailingSince.IsZero() {
			out.Failing, out.Why = st.FailingSince, core.AuditCopyFaultOf(st.Error)
			out.Entry = core.AuditCopyEntryOf(st.Error)
		}
		if st.Oldest.IsZero() {
			return nil
		}
		out.Waiting, err = tx.AuditCopyWaiting(ctx, copyCountedAhead)
		out.OrMore = out.Waiting == copyCountedAhead
		return err
	})
	if err != nil {
		return core.AuditCopy{}, err
	}
	return out, nil
}
