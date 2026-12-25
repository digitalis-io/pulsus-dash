package store

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgconn/ctxwatch"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// Lease connections (ADR-0073 §1, §9). LeaseConn, Listen and Reserved come from a separate pool on
// alerting.lease.dsn_ref (default: the app URL) and MUST reach Postgres directly or through a
// session-mode pooler: LISTEN and the shutdown's termination by backend pid are session state.
// Every open passes checkSession: two separate transactions must report the same backend pid,
// and current_user must be the main pool's role; else the open fails with core.ErrNeedsSession.
// Cancelling a context on a lease connection sends a cancel request, so the statement in flight
// is aborted by the server and the connection survives (the default would close it).

const (
	leaseAcquireTimeout = "500ms"
	leaseRenewTimeout   = "2s"
	// leaseIdleTimeout ends a lease transaction whose process stands still before its COMMIT or
	// ROLLBACK (#848): granted or refused, it holds the lease's row. A release and a yield have it too.
	leaseIdleTimeout = "2s"
	// fencedBudget bounds a fenced transaction (ADR-0073 §2): it holds the guard's share lock,
	// which delays a renewal, for at most this long.
	fencedBudget    = 2 * time.Second
	fencedBudgetSQL = "2s"
	// terminatePoll is the interval of the pg_stat_activity check after pg_terminate_backend.
	terminatePoll = 20 * time.Millisecond
	// listenRetry is the wait before a broken LISTEN connection is reopened; listenOpenTimeout
	// bounds its connect and session check.
	listenRetry       = time.Second
	listenOpenTimeout = 5 * time.Second
	// commitBudget bounds the client's wait for a lease transaction's COMMIT reply.
	commitBudget = time.Second
	// rollbackBudget bounds the ROLLBACK after a failed lease statement.
	rollbackBudget = time.Second
	// leasePoolMax: a replica's lease connections are the lease loop's, the reserved release
	// connection and four LISTENs: the lease, the rule cache (#569), the delivery jobs (the
	// worker, with delivery enabled) and the alert feed (#640). Every one is hijacked, so it
	// leaves the pool and MaxConns does not count it: each user holds one at a time and closes it
	// before a reopen, which bounds them at six (docs/server/database.md#connections-per-replica).
	leasePoolMax = 6
)

// leasePoolConfig returns cfg adjusted for lease connections.
func leasePoolConfig(cfg *pgxpool.Config) *pgxpool.Config {
	cfg.MaxConns = leasePoolMax
	cfg.ConnConfig.RuntimeParams["application_name"] = appName(cfg) + leaseAppSuffix
	cfg.ConnConfig.BuildContextWatcherHandler = func(c *pgconn.PgConn) ctxwatch.Handler {
		return &pgconn.CancelRequestContextWatcherHandler{Conn: c, DeadlineDelay: time.Second}
	}
	return cfg
}

// UseLeaseURL points the lease connections at url (alerting.lease.dsn_ref). Without it they use
// the URL the Db was opened with. It does not connect.
func (d *Db) UseLeaseURL(ctx context.Context, url string) error {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return ErrInvalidConnString
	}
	pool, err := pgxpool.NewWithConfig(ctx, leasePoolConfig(cfg))
	if err != nil {
		return scrub(fmt.Errorf("store: open lease pool: %w", err), cfg.ConnConfig.Password)
	}
	d.leaseMu.Lock()
	old := d.lease
	d.lease, d.leasePassword = pool, cfg.ConnConfig.Password
	d.leaseMu.Unlock()
	if old != nil {
		old.Close()
	}
	return nil
}

func (d *Db) leasePool() (*pgxpool.Pool, string) {
	d.leaseMu.Lock()
	defer d.leaseMu.Unlock()
	return d.lease, d.leasePassword
}

// sessionProbe runs one transaction `SELECT pg_backend_pid(), current_user` on a connection.
type sessionProbe func(ctx context.Context) (pid int32, role string, err error)

// checkSession runs probe twice and checks that both report the same backend and the main pool's
// role (ADR-0073 §1). Equal pids are a check, not a proof: the requirement is documented.
func checkSession(ctx context.Context, probe sessionProbe, wantRole string) (int32, error) {
	pid1, role1, err := probe(ctx)
	if err != nil {
		return 0, err
	}
	pid2, role2, err := probe(ctx)
	if err != nil {
		return 0, err
	}
	if pid1 != pid2 || role1 != wantRole || role2 != wantRole {
		return 0, core.ErrNeedsSession
	}
	return pid1, nil
}

// hijackLease takes one connection from the lease pool, removes it from the pool and checks that
// it is session-affine. Nothing else runs on a connection that fails the check.
func (d *Db) hijackLease(ctx context.Context) (*pgx.Conn, int32, error) {
	pool, password := d.leasePool()
	role, err := d.mainRole(ctx)
	if err != nil {
		return nil, 0, err
	}
	pc, err := pool.Acquire(ctx)
	if err != nil {
		return nil, 0, scrub(fmt.Errorf("store: lease connection: %w", err), password)
	}
	conn := pc.Hijack()
	pid, err := checkSession(ctx, func(ctx context.Context) (int32, string, error) { return sessionTx(ctx, conn) }, role)
	if err != nil {
		_ = conn.Close(context.WithoutCancel(ctx))
		if errors.Is(err, core.ErrNeedsSession) {
			return nil, 0, err
		}
		return nil, 0, scrub(fmt.Errorf("store: lease session check: %w", err), password)
	}
	return conn, pid, nil
}

// LeaseConn is one hijacked connection that runs every TryAcquire and Renew of a lease loop. Each
// call is BEGIN; the transaction's limits; the statement; COMMIT, one round trip each. After a
// connection error the connection is reopened on the next call. Calls are not concurrent (the
// lease loop is one goroutine); InFlight may be called from any goroutine.
type LeaseConn struct {
	d *Db

	mu       sync.Mutex
	conn     *pgx.Conn
	pid      int32
	inFlight bool

	// itest hooks (export_itest.go); nil in production.
	afterStatement, beforeCommit func()
}

// OpenLeaseConn opens the lease loop's connection; core.ErrNeedsSession when it is not
// session-affine.
func (d *Db) OpenLeaseConn(ctx context.Context) (*LeaseConn, error) {
	c := &LeaseConn{d: d}
	conn, pid, err := d.hijackLease(ctx)
	if err != nil {
		return nil, err
	}
	c.conn, c.pid = conn, pid
	return c, nil
}

// InFlight reports the backend pid and whether a lease transaction is between BEGIN and the
// reply to its COMMIT or ROLLBACK. A transaction whose end was never confirmed (the connection
// broke after COMMIT was sent) stays in flight until the connection is reopened.
func (c *LeaseConn) InFlight() (pid int32, inFlight bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.pid, c.inFlight
}

// Close closes the connection.
func (c *LeaseConn) Close() {
	c.mu.Lock()
	conn := c.conn
	c.conn = nil
	c.mu.Unlock()
	if conn != nil {
		ctx, cancel := context.WithTimeout(context.Background(), rollbackBudget)
		defer cancel()
		_ = conn.Close(ctx)
	}
}

// do runs one lease transaction: stmt between BEGIN (with its limits) and COMMIT.
func (c *LeaseConn) do(ctx context.Context, timeout string, stmt func(context.Context, *dbgen.Queries) error) error {
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil || conn.IsClosed() {
		nc, pid, err := c.d.hijackLease(ctx)
		if err != nil {
			return err
		}
		c.mu.Lock()
		c.conn, c.pid, c.inFlight, conn = nc, pid, false, nc
		c.mu.Unlock()
	}
	_, password := c.d.leasePool()
	c.mu.Lock()
	c.inFlight = true
	c.mu.Unlock()
	resolved := false
	defer func() {
		c.mu.Lock()
		if resolved {
			c.inFlight = false
		}
		c.mu.Unlock()
	}()
	fail := func(err error) error {
		// Roll back; a connection that cannot is closed and reopened by the next call.
		rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), rollbackBudget)
		defer cancel()
		if !conn.IsClosed() {
			if _, rerr := conn.Exec(rctx, "ROLLBACK"); rerr == nil {
				resolved = true
				return scrub(err, password)
			}
			_ = conn.Close(rctx)
		}
		c.mu.Lock()
		c.conn = nil
		c.mu.Unlock()
		return scrub(err, password)
	}
	if _, err := conn.Exec(ctx, "BEGIN ISOLATION LEVEL READ COMMITTED"); err != nil {
		return fail(fmt.Errorf("store: lease begin: %w", err))
	}
	if _, err := conn.Exec(ctx, "SELECT set_config('statement_timeout', $1, true), set_config('idle_in_transaction_session_timeout', $2, true)", timeout, leaseIdleTimeout); err != nil {
		return fail(fmt.Errorf("store: lease limits: %w", err))
	}
	if err := stmt(ctx, dbgen.New(conn)); err != nil {
		return fail(err)
	}
	if c.afterStatement != nil {
		c.afterStatement()
	}
	if c.beforeCommit != nil {
		c.beforeCommit()
	}
	// Once the statement has run, its COMMIT is not cancelled: a cancel (a NOTIFY preempting an
	// attempt, or Release stopping the loop) could otherwise abort the reply after the server
	// committed, leaving this process holding a lease it does not know about (#586). The server's
	// statement_timeout and commitBudget bound it; Release terminates a transaction in flight.
	cctx, ccancel := context.WithTimeout(context.WithoutCancel(ctx), commitBudget)
	defer ccancel()
	if _, err := conn.Exec(cctx, "COMMIT"); err != nil {
		// The COMMIT's outcome is unknown when the connection broke: stay in flight (the shutdown
		// terminates the backend) until the next call reopens it.
		if !conn.IsClosed() {
			resolved = true
		} else {
			c.mu.Lock()
			c.conn = nil
			c.mu.Unlock()
		}
		return scrub(fmt.Errorf("store: lease commit: %w", err), password)
	}
	resolved = true
	return nil
}

func ttlMs(ttl time.Duration) int64 { return ttl.Milliseconds() }

// pgTime reads a timestamptz; ±infinity and NULL read as the zero time.
func pgTime(t pgtype.Timestamptz) time.Time {
	if !t.Valid || t.InfinityModifier != pgtype.Finite {
		return time.Time{}
	}
	return t.Time
}

// TryAcquire runs the acquire statement (ADR-0073 §2) under a 500 ms statement timeout. The row
// is returned whether or not the lease was acquired. A live lease this holder already holds is
// adopted unchanged (Acquired and Adopted, same token and expiry).
func (c *LeaseConn) TryAcquire(ctx context.Context, key string, holder uuid.UUID, ttl time.Duration) (core.AcquireResult, error) {
	var row dbgen.TryAcquireLeaseRow
	err := c.do(ctx, leaseAcquireTimeout, func(ctx context.Context, q *dbgen.Queries) error {
		var err error
		row, err = q.TryAcquireLease(ctx, dbgen.TryAcquireLeaseParams{JobKey: key, Holder: pgUUID(holder), TtlMs: ttlMs(ttl)})
		if err != nil {
			return fmt.Errorf("store: acquire lease: %w", err)
		}
		return nil
	})
	if err != nil {
		return core.AcquireResult{}, err
	}
	r := core.LeaseRow{Holder: uuid.UUID(row.Holder.Bytes), Fencing: row.Fencing, AcquiredAt: pgTime(row.AcquiredAt),
		ExpiresAt: pgTime(row.ExpiresAt), PGNow: pgTime(row.PgNow)}
	r.Live = r.ExpiresAt.After(r.PGNow)
	return core.AcquireResult{Acquired: row.Acquired, Adopted: row.Adopted, Row: r}, nil
}

// Renew runs the renew statement under a 2 s statement timeout. ok is false when no row matched:
// the lease is no longer this holder's with this token.
func (c *LeaseConn) Renew(ctx context.Context, f core.Fence, ttl time.Duration) (expires, pgNow time.Time, ok bool, err error) {
	var row dbgen.RenewLeaseRow
	found := true
	err = c.do(ctx, leaseRenewTimeout, func(ctx context.Context, q *dbgen.Queries) error {
		var err error
		row, err = q.RenewLease(ctx, dbgen.RenewLeaseParams{TtlMs: ttlMs(ttl), JobKey: f.JobKey, Holder: pgUUID(f.Holder), Fencing: f.Token})
		if errors.Is(err, pgx.ErrNoRows) {
			found = false
			return nil
		}
		if err != nil {
			return fmt.Errorf("store: renew lease: %w", err)
		}
		return nil
	})
	if err != nil {
		return time.Time{}, time.Time{}, false, err
	}
	if !found {
		return time.Time{}, time.Time{}, false, nil
	}
	return pgTime(row.ExpiresAt), pgTime(row.PgNow), true, nil
}

// Reserved is one hijacked lease connection kept for the shutdown release, so a release never
// waits for the pool.
type Reserved struct {
	d    *Db
	mu   sync.Mutex
	conn *pgx.Conn
}

// Reserve takes and checks the release connection.
func (d *Db) Reserve(ctx context.Context) (*Reserved, error) {
	conn, _, err := d.hijackLease(ctx)
	if err != nil {
		return nil, err
	}
	return &Reserved{d: d, conn: conn}, nil
}

// terminateOn runs pg_terminate_backend(pid) (a role may signal its own backends) and polls
// pg_stat_activity every 20 ms until the backend is gone or ctx ends.
func terminateOn(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, pid int32) (bool, error) {
	var signalled bool
	if err := q.QueryRow(ctx, "SELECT pg_terminate_backend($1)", pid).Scan(&signalled); err != nil {
		return false, fmt.Errorf("store: terminate backend: %w", err)
	}
	t := time.NewTicker(terminatePoll)
	defer t.Stop()
	for {
		var n int
		if err := q.QueryRow(ctx, "SELECT count(*)::int FROM pg_stat_activity WHERE pid = $1", pid).Scan(&n); err != nil {
			return false, fmt.Errorf("store: backend check: %w", err)
		}
		if n == 0 {
			return true, nil
		}
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-t.C:
		}
	}
}

// Release releases the lease by holder on the reserved connection and NOTIFYs, in one
// transaction.
func (r *Reserved) Release(ctx context.Context, key string, holder uuid.UUID) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, password := r.d.leasePool()
	ok, err := releaseOn(ctx, r.conn, key, holder)
	return ok, scrub(err, password)
}

// Terminate terminates backend pid and waits until it is gone, on the reserved connection.
func (r *Reserved) Terminate(ctx context.Context, pid int32) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, password := r.d.leasePool()
	gone, err := terminateOn(ctx, r.conn, pid)
	return gone, scrub(err, password)
}

// Close closes the reserved connection.
func (r *Reserved) Close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), rollbackBudget)
	defer cancel()
	_ = r.conn.Close(ctx)
}

// Listen LISTENs on dash_alerting_lease (ListenChannel with the lease channel).
func (d *Db) Listen(ctx context.Context, wake, ready chan<- struct{}) error {
	return d.ListenChannel(ctx, core.NotifyAlertingLease, wake, ready)
}

// ListenChannel LISTENs on ch on its own hijacked lease connection. It makes a non-blocking send
// on ready each time LISTEN becomes active (first registration and every reconnect), and on wake
// per notification. After a connection error it closes the connection and retries after 1 s. It
// returns nil when ctx ends, and core.ErrNeedsSession at once when a connection fails the session
// check. ch must be one of the core.NotifyChannel constants.
func (d *Db) ListenChannel(ctx context.Context, ch core.NotifyChannel, wake, ready chan<- struct{}) error {
	if ch != core.NotifyAlertingLease && ch != core.NotifyAlertingRules && ch != core.NotifyDeliveryJobs {
		return fmt.Errorf("store: unknown notify channel %q", ch)
	}
	for {
		err := d.listenOnce(ctx, ch, wake, ready)
		if ctx.Err() != nil {
			return nil
		}
		if errors.Is(err, core.ErrNeedsSession) {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(listenRetry):
		}
	}
}

// ListenNotices LISTENs on chs (core.NotifyChannel constants, the alert feed's first) on one
// hijacked lease connection and sends each notification, with its payload, on out without
// blocking (#640 §4.3). It makes a non-blocking send on ready each time LISTEN becomes active
// (first registration and every reconnect) and whenever out could not take a notice: the reader
// then resyncs, as it must after a gap. After a connection error it closes the connection and
// retries after 1 s. It returns nil when ctx ends, and core.ErrNeedsSession at once when a
// connection fails the session check.
func (d *Db) ListenNotices(ctx context.Context, chs []core.NotifyChannel, out chan<- core.Notice, ready chan<- struct{}) error {
	if len(chs) == 0 {
		return errors.New("store: no notify channel")
	}
	for _, ch := range chs {
		if ch != core.NotifyAlertingLease && ch != core.NotifyAlertingRules && ch != core.NotifyDeliveryJobs && ch != core.NotifyAlertFeed &&
			ch != core.NotifyIncidentFeed {
			return fmt.Errorf("store: unknown notify channel %q", ch)
		}
	}
	for {
		err := d.listenNoticesOnce(ctx, chs, out, ready)
		if ctx.Err() != nil {
			return nil
		}
		if errors.Is(err, core.ErrNeedsSession) {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(listenRetry):
		}
	}
}

func (d *Db) listenNoticesOnce(ctx context.Context, chs []core.NotifyChannel, out chan<- core.Notice, ready chan<- struct{}) error {
	octx, cancel := context.WithTimeout(ctx, listenOpenTimeout)
	conn, _, err := d.hijackLease(octx)
	cancel()
	if err != nil {
		return err
	}
	defer func() {
		cctx, cancel := context.WithTimeout(context.Background(), rollbackBudget)
		defer cancel()
		_ = conn.Close(cctx)
	}()
	// The channels are constant identifiers (checked above), so they are not quoted: the query
	// text starts "LISTEN dash_alert_feed", which operators and tests look for.
	q := ""
	for i, ch := range chs {
		if i > 0 {
			q += "; "
		}
		q += "LISTEN " + string(ch)
	}
	if _, err := conn.Exec(ctx, q); err != nil {
		return err
	}
	signal := func() {
		select {
		case ready <- struct{}{}:
		default:
		}
	}
	signal()
	for {
		n, err := conn.WaitForNotification(ctx)
		if err != nil {
			return err
		}
		select {
		case out <- core.Notice{Channel: core.NotifyChannel(n.Channel), Payload: n.Payload}:
		default:
			signal() // a notice is lost: the reader resyncs
		}
	}
}

func (d *Db) listenOnce(ctx context.Context, ch core.NotifyChannel, wake, ready chan<- struct{}) error {
	octx, cancel := context.WithTimeout(ctx, listenOpenTimeout)
	conn, _, err := d.hijackLease(octx)
	cancel()
	if err != nil {
		return err
	}
	defer func() {
		cctx, cancel := context.WithTimeout(context.Background(), rollbackBudget)
		defer cancel()
		_ = conn.Close(cctx)
	}()
	// ch is a constant identifier (checked above), so it is not quoted: the query text stays
	// "LISTEN dash_alerting_lease", which operators and tests look for in pg_stat_activity.
	if _, err := conn.Exec(ctx, "LISTEN "+string(ch)); err != nil {
		return err
	}
	// LISTEN is active: a notification sent before (at start-up, or while this connection was
	// down) is not lost, because the listener acts on ready.
	select {
	case ready <- struct{}{}:
	default:
	}
	for {
		if _, err := conn.WaitForNotification(ctx); err != nil {
			return err
		}
		select {
		case wake <- struct{}{}:
		default:
		}
	}
}
