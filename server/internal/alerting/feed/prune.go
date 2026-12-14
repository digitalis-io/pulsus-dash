package feed

import (
	"context"
	"errors"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// AckLogKeep is how long the ack log keeps a row (T11 §4.6): a reconnect within it resumes with
// the ack frames it missed.
const AckLogKeep = 7 * 24 * time.Hour

// PruneAckLog deletes, per organisation and in its own transaction, the ack log's contiguous
// prefix older than now − keep and moves its pruned_through (#640 §3.3). It runs in the daily
// prune pass of every replica; concurrent prunes serialise on each organisation's seq row. It
// returns the rows deleted and every organisation's error joined.
func PruneAckLog(ctx context.Context, db *store.Db, keep time.Duration, now time.Time) (int64, error) {
	orgs, err := db.AlertingOrgIDs(ctx)
	if err != nil {
		return 0, err
	}
	cutoff := now.Add(-keep)
	var total int64
	var errs []error
	for _, org := range orgs {
		err := db.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			n, err := tx.PruneAckLog(ctx, cutoff)
			total += n
			return err
		})
		if err != nil {
			errs = append(errs, err)
		}
	}
	return total, errors.Join(errs...)
}

// PruneReplayHours deletes, per organisation and in its own transaction, the replay hours older
// than its alert history floor less 3 days (#666): no state-at read reaches them. It runs in the
// daily prune pass of every replica and returns the rows deleted and every organisation's error
// joined.
func PruneReplayHours(ctx context.Context, db *store.Db) (int64, error) {
	orgs, err := db.AlertingOrgIDs(ctx)
	if err != nil {
		return 0, err
	}
	var total int64
	var errs []error
	for _, org := range orgs {
		err := db.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			n, err := tx.PruneReplayHours(ctx)
			total += n
			return err
		})
		if err != nil {
			errs = append(errs, err)
		}
	}
	return total, errors.Join(errs...)
}
