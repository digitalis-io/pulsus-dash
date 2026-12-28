package store

import (
	"context"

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

// viewerOf is nil when nobody said. The database then shows shared boards only, once sign-in is on.
func viewerOf(ctx context.Context) *string {
	if v, ok := ctx.Value(viewerKey{}).(string); ok {
		return &v
	}
	return nil
}
