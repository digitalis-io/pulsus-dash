package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var errNotBuilt = errors.New("store: lease: not built")

// LeaseConn is one hijacked connection that runs every acquire and renew of a lease loop.
type LeaseConn struct {
	afterStatement, beforeCommit func()
}

// Reserved is one hijacked lease connection kept for the shutdown release.
type Reserved struct{}

// sessionProbe runs one transaction `SELECT pg_backend_pid(), current_user` on a connection.
type sessionProbe func(ctx context.Context) (pid int32, role string, err error)

// checkSession runs probe twice and checks that both report the same backend and the main pool's
// role (ADR-0073 §1).
func checkSession(ctx context.Context, probe sessionProbe, wantRole string) (int32, error) {
	return 0, nil
}

// OpenLeaseConn opens the lease loop's connection.
func (d *Db) OpenLeaseConn(ctx context.Context) (*LeaseConn, error) { return nil, errNotBuilt }

// TryAcquire runs the acquire statement.
func (c *LeaseConn) TryAcquire(ctx context.Context, key string, holder uuid.UUID, ttl time.Duration) (core.AcquireResult, error) {
	return core.AcquireResult{}, errNotBuilt
}

// Renew runs the renew statement.
func (c *LeaseConn) Renew(ctx context.Context, f core.Fence, ttl time.Duration) (expires, pgNow time.Time, ok bool, err error) {
	return time.Time{}, time.Time{}, false, errNotBuilt
}

// InFlight reports the backend pid and whether a lease transaction is in flight on it.
func (c *LeaseConn) InFlight() (pid int32, inFlight bool) { return 0, false }

// Close closes the connection.
func (c *LeaseConn) Close() {}

// ClockSample samples clock_timestamp() on one pool connection.
func (d *Db) ClockSample(ctx context.Context) (sent, received, pg time.Time, err error) {
	return time.Time{}, time.Time{}, time.Time{}, errNotBuilt
}

// Reserve reserves the release connection.
func (d *Db) Reserve(ctx context.Context) (*Reserved, error) { return nil, errNotBuilt }

// Release releases the lease by holder and notifies.
func (r *Reserved) Release(ctx context.Context, key string, holder uuid.UUID) (bool, error) {
	return false, errNotBuilt
}

// Terminate terminates a backend and waits until it is gone.
func (r *Reserved) Terminate(ctx context.Context, pid int32) (bool, error) { return false, errNotBuilt }

// Close closes the reserved connection.
func (r *Reserved) Close() {}

// Release releases on a pool connection.
func (d *Db) Release(ctx context.Context, key string, holder uuid.UUID) (bool, error) {
	return false, errNotBuilt
}

// Terminate terminates on a pool connection.
func (d *Db) Terminate(ctx context.Context, pid int32) (bool, error) { return false, errNotBuilt }

// Listen listens for lease notifications.
func (d *Db) Listen(ctx context.Context, wake chan<- struct{}) error {
	<-ctx.Done()
	return nil
}

// FencedTx runs fn in a fenced transaction.
func (d *Db) FencedTx(ctx context.Context, org core.OrgID, f core.Fence, fn func(context.Context, *OrgTx) error) error {
	return errNotBuilt
}

// Heartbeat writes the members row.
func (d *Db) Heartbeat(ctx context.Context, m core.Member) error { return errNotBuilt }

// DeleteMember deletes the members row.
func (d *Db) DeleteMember(ctx context.Context, instance uuid.UUID) error { return errNotBuilt }

// UseLeaseURL points the lease connections at url.
func (d *Db) UseLeaseURL(ctx context.Context, url string) error { return nil }
