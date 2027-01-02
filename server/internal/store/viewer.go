package store

import (
	"context"
	"fmt"

	"github.com/google/uuid"
)

// Who a transaction is for (#60, #879, migration 50). Every statement on boards leaves out other people's Personal
// boards by itself; the database does it again, by the viewer the transaction was bound with. The viewer travels in the
// context: the session middleware says whose request it is, serve that its loops are the server's own.

type viewerKey struct{}

// systemViewer sees every board.
const systemViewer = "system"

// WithViewer says that the transactions under ctx are for this user.
func WithViewer(ctx context.Context, user uuid.UUID) context.Context {
	return context.WithValue(ctx, viewerKey{}, user.String())
}

// WithSystem says that they are the server's own work, for no person: evaluating, delivering, sweeping.
func WithSystem(ctx context.Context) context.Context {
	return context.WithValue(ctx, viewerKey{}, systemViewer)
}

// asSystem runs fn, a statement of the audit log, as the server itself, which sees every Personal area, and puts back whom the transaction is for. It was bound for the caller first, so one of the
// local principal is refused while sign-in is on. fn reads all its rows itself. Its error is the one returned: after one of the database the transaction is over, and with it the setting.
func (t *OrgTx) asSystem(ctx context.Context, fn func() error) error {
	const set = "SELECT set_config('pulsus.viewer', $1, true)"
	var caller string
	if err := t.tx.QueryRow(ctx, "SELECT coalesce(current_setting('pulsus.viewer', true), '')").Scan(&caller); err != nil {
		return fmt.Errorf("store: viewer: %w", err)
	}
	if _, err := t.tx.Exec(ctx, set, systemViewer); err != nil {
		return fmt.Errorf("store: viewer: %w", err)
	}
	err := fn()
	if _, back := t.tx.Exec(ctx, set, caller); err == nil && back != nil {
		return fmt.Errorf("store: viewer: %w", back)
	}
	return err
}

// sharedViewer is nobody in particular: it matches no owner, so it sees Shared only and makes nothing in Personal.
const sharedViewer = "shared"

// WithShared says that they are for a caller who has no Personal area: a service account.
func WithShared(ctx context.Context) context.Context {
	return context.WithValue(ctx, viewerKey{}, sharedViewer)
}

// viewerOf is nil when nobody said. The database then shows shared boards only, once sign-in is on.
func viewerOf(ctx context.Context) *string {
	if v, ok := ctx.Value(viewerKey{}).(string); ok {
		return &v
	}
	return nil
}
