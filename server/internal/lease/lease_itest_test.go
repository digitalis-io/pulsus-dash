//go:build itest

package lease_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

const key = core.JobAlertingLeader

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// env is a migrated database with the lease_probe table, the app role's store and the bootstrap
// organisation.
type env struct {
	tdb   *storetest.TestDB
	db    *store.Db
	org   core.OrgID
	super *storetest.Session
}

func setup(t *testing.T, c storetest.Cluster) *env {
	t.Helper()
	tdb := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	storetest.Exec(t, tdb.SuperURL, "CREATE TABLE lease_probe (holder uuid NOT NULL, fencing bigint NOT NULL, seq bigint NOT NULL)")
	storetest.Exec(t, tdb.SuperURL, "GRANT SELECT, INSERT ON lease_probe TO pulsus_app")
	db, err := store.Open(itestCtx(t), tdb.AppURL, 8)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	if err := db.UseLeaseURL(itestCtx(t), tdb.AppURL); err != nil {
		t.Fatal(err)
	}
	st, err := db.InstallState(itestCtx(t))
	if err != nil {
		t.Fatal(err)
	}
	return &env{tdb: tdb, db: db, org: st.BootstrapOrg, super: storetest.OpenSession(t, tdb.SuperURL)}
}

func (e *env) probe(holder uuid.UUID, fencing int64, seq int) func(context.Context, *store.OrgTx) error {
	return func(ctx context.Context, tx *store.OrgTx) error {
		return tx.ExecForTest(ctx, "INSERT INTO lease_probe VALUES ($1, $2, $3)", holder, fencing, seq)
	}
}

func (e *env) count(t *testing.T, fencing int64) int {
	t.Helper()
	n, _ := strconv.Atoi(e.super.String("SELECT count(*)::text FROM lease_probe WHERE fencing = $1", fencing))
	return n
}

// row returns the committed holder, token and whether the lease is live.
func (e *env) row(t *testing.T) (string, int64, bool) {
	t.Helper()
	r, err := e.super.Rows("SELECT holder::text, fencing::text, (expires_at > now())::text FROM job_leases WHERE job_key = $1", key)
	if err != nil || len(r) != 1 {
		t.Fatalf("lease row: %v %v", err, r)
	}
	f, _ := strconv.ParseInt(r[0][1], 10, 64)
	return r[0][0], f, r[0][2] == "true"
}

// lockWaiters counts the backends of the test database waiting on a lock.
func (e *env) lockWaiters(t *testing.T) int {
	t.Helper()
	n, _ := strconv.Atoi(e.super.String("SELECT count(*)::text FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", e.tdb.Name))
	return n
}

func (e *env) waitExpired(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for e.super.String("SELECT (expires_at <= now())::text FROM job_leases WHERE job_key = $1", key) != "true" {
		if time.Now().After(deadline) {
			t.Fatal("lease never expired")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func quiet() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

// TestLeaseTakeoverWaitsForGuard is itest:lease-fencing (T11-011): a takeover UPDATE waits for the
// deposed holder's guarded transaction, which commits first.
func TestLeaseTakeoverWaitsForGuard(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := setup(t, c)
			ctx := itestCtx(t)
			connA, err := e.db.OpenLeaseConn(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer connA.Close()
			a := uuid.New()
			res, err := connA.TryAcquire(ctx, key, a, time.Second)
			if err != nil || !res.Acquired {
				t.Fatalf("A acquire: %+v %v", res, err)
			}
			f := core.Fence{JobKey: key, Holder: a, Token: res.Row.Fencing}
			inside, let := make(chan struct{}), make(chan struct{})
			var seq atomic.Int32
			var fencedDone, bDone atomic.Int32
			txErr := make(chan error, 1)
			go func() {
				txErr <- e.db.FencedTx(ctx, e.org, f, func(ctx context.Context, tx *store.OrgTx) error {
					if err := e.probe(a, f.Token, 1)(ctx, tx); err != nil {
						return err
					}
					close(inside)
					<-let
					return nil
				})
				fencedDone.Store(seq.Add(1))
			}()
			<-inside
			e.waitExpired(t)
			connB, err := e.db.OpenLeaseConn(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer connB.Close()
			bRes := make(chan core.AcquireResult, 1)
			bErr := make(chan error, 1)
			go func() {
				r, err := connB.TryAcquire(ctx, key, uuid.New(), 15*time.Second)
				bDone.Store(seq.Add(1))
				bRes <- r
				bErr <- err
			}()
			time.Sleep(200 * time.Millisecond)
			if bDone.Load() != 0 {
				t.Fatal("B's acquire returned while A held the guard")
			}
			if n := e.lockWaiters(t); n < 1 {
				t.Errorf("%d backends waiting on a lock, want B's", n)
			}
			close(let)
			if err := <-txErr; err != nil {
				t.Fatalf("A's FencedTx: %v", err)
			}
			r, err := <-bRes, <-bErr
			if err != nil || !r.Acquired || r.Row.Fencing != f.Token+1 {
				t.Fatalf("B acquire = %+v %v, want token %d", r, err, f.Token+1)
			}
			if fencedDone.Load() != 1 || bDone.Load() != 2 {
				t.Errorf("order: FencedTx %d, B %d; want A's commit first", fencedDone.Load(), bDone.Load())
			}
			if n := e.count(t, f.Token); n != 1 {
				t.Errorf("%d rows with token %d, want 1", n, f.Token)
			}
			if err := e.db.FencedTx(ctx, e.org, f, e.probe(a, f.Token, 2)); !errors.Is(err, core.ErrFenced) {
				t.Errorf("A's next FencedTx: %v, want ErrFenced", err)
			}
			if n := e.count(t, f.Token); n != 1 {
				t.Errorf("%d rows with token %d after the fenced write, want 1", n, f.Token)
			}
		})
	}
}

// TestLeaseDeposedWriteRejected is itest:lease-fencing with A's clock held: A never reaches its
// local deadline, so only the guard stops its write (T16-006). The TTL is 4 s, not 1 s: below the
// 3 s deadline margin a lease steps down at once.
func TestLeaseDeposedWriteRejected(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := setup(t, c)
			ctx := itestCtx(t)
			frozen := time.Now()
			a := uuid.New()
			la := lease.New(lease.FromDB(e.db), key, a, lease.Params{TTL: 4 * time.Second, Renew: time.Hour, Poll: time.Second},
				lease.Options{Now: func() time.Time { return frozen }, Logger: quiet()})
			ws := make(chan *leader.Writer, 1)
			cand := leader.New(leader.Deps{DB: e.db, Lease: la, Org: e.org, Logger: quiet(),
				Self: core.Member{Instance: a, Name: "a", Version: "test", Roles: []string{"all"}, StartedAt: time.Now()},
				Work: func(ctx context.Context, w *leader.Writer) error {
					select {
					case ws <- w:
					default:
					}
					return nil
				}})
			go cand.Run(ctx)
			defer func() {
				sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				_ = cand.Shutdown(sctx)
			}()
			var w *leader.Writer
			select {
			case w = <-ws:
			case <-time.After(10 * time.Second):
				t.Fatal("A never led")
			}
			f := w.Fence()
			e.waitExpired(t)
			connB, err := e.db.OpenLeaseConn(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer connB.Close()
			if r, err := connB.TryAcquire(ctx, key, uuid.New(), 15*time.Second); err != nil || r.Row.Fencing != f.Token+1 {
				t.Fatalf("B acquire = %+v %v, want token %d", r, err, f.Token+1)
			}
			if _, ok := la.Current(); !ok {
				t.Fatal("A stopped leading before its write (the clock is held)")
			}
			if err := w.Write(ctx, e.org, e.probe(a, f.Token, 1)); !errors.Is(err, core.ErrFenced) {
				t.Errorf("A's write: %v, want ErrFenced", err)
			}
			if n := e.count(t, f.Token); n != 0 {
				t.Errorf("%d rows with A's token, want 0", n)
			}
			time.Sleep(100 * time.Millisecond)
			if _, ok := la.Current(); ok {
				t.Error("A still leads after its write was fenced")
			}
		})
	}
}

// TestRefusedWriteIsWrittenAgain (#832): a leader is frozen between BEGIN and the guard, and nobody
// takes over. Its write is refused, its term ends, and the same process leads again under a new
// token, whose pass makes the write.
func TestRefusedWriteIsWrittenAgain(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := setup(t, c)
			ctx := itestCtx(t)
			var pause atomic.Bool
			db, err := store.OpenPausingForTest(ctx, e.tdb.AppURL, 8, "GuardLease", func() {
				if pause.CompareAndSwap(true, false) {
					e.waitExpired(t)
				}
			})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			e.db = db
			// The process's clock stands still while it is frozen, so its own deadline does not end the term.
			started := time.Now()
			var frozen atomic.Bool
			frozen.Store(true)
			now := func() time.Time {
				if frozen.Load() {
					return started
				}
				return time.Now()
			}
			a := uuid.New()
			la := lease.New(lease.FromDB(e.db), key, a, lease.Params{TTL: 5 * time.Second, Renew: time.Hour, Poll: time.Second},
				lease.Options{Now: now, Logger: quiet()})
			type outcome struct {
				token int64
				err   error
			}
			out := make(chan outcome, 2)
			first, written := true, false // the pass's own: one pass runs at a time
			cand := leader.New(leader.Deps{DB: e.db, Lease: la, Org: e.org, Logger: quiet(),
				Self: core.Member{Instance: a, Name: "a", Version: "test", Roles: []string{"all"}, StartedAt: time.Now()},
				Work: func(ctx context.Context, w *leader.Writer) error {
					if written {
						return nil
					}
					if first {
						// A fenced transaction has 2 s: begin it when the lease has about 1 s left.
						first = false
						time.Sleep(4 * time.Second)
						pause.Store(true)
						defer frozen.Store(false)
					}
					err := w.Write(ctx, e.org, e.probe(a, w.Fence().Token, 1))
					written = err == nil
					out <- outcome{w.Fence().Token, err}
					return err
				}})
			go cand.Run(ctx)
			defer func() {
				sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				_ = cand.Shutdown(sctx)
			}()
			next := func() outcome {
				select {
				case o := <-out:
					return o
				case <-time.After(20 * time.Second):
					t.Fatal("no write")
					return outcome{}
				}
			}
			o1 := next()
			if !errors.Is(o1.err, core.ErrFenced) {
				t.Fatalf("the frozen leader's write: %v, want ErrFenced", o1.err)
			}
			o2 := next()
			if o2.err != nil || o2.token != o1.token+1 {
				t.Errorf("the next write: %v with token %d, want it written with token %d", o2.err, o2.token, o1.token+1)
			}
			if n1, n2 := e.count(t, o1.token), e.count(t, o1.token+1); n1 != 0 || n2 != 1 {
				t.Errorf("%d rows with the old token and %d with the new one, want 0 and 1", n1, n2)
			}
		})
	}
}

// TestHealthyLeaderIsNeverFenced (#832): writes for more than two TTLs, over the renewals, on a
// process whose clock is hours from the database's. Only the database's clock judges a lease.
func TestHealthyLeaderIsNeverFenced(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, skew := range []time.Duration{-3 * time.Hour, 3 * time.Hour} {
			t.Run(c.Name+"/"+skew.String(), func(t *testing.T) {
				e := setup(t, c)
				ctx := itestCtx(t)
				a := uuid.New()
				la := lease.New(lease.FromDB(e.db), key, a, lease.Params{TTL: 5 * time.Second, Renew: 500 * time.Millisecond, Poll: time.Second},
					lease.Options{Now: func() time.Time { return time.Now().Add(skew) }, Logger: quiet()})
				done := make(chan error, 1)
				cand := leader.New(leader.Deps{DB: e.db, Lease: la, Org: e.org, Logger: quiet(),
					Self: core.Member{Instance: a, Name: "a", Version: "test", Roles: []string{"all"}, StartedAt: time.Now()},
					Work: func(ctx context.Context, w *leader.Writer) error {
						var err error
						for i, end := 1, time.Now().Add(11*time.Second); err == nil && time.Now().Before(end); i++ {
							if err = w.Write(ctx, e.org, e.probe(a, w.Fence().Token, i)); err == nil {
								w.MarkProgress()
								time.Sleep(50 * time.Millisecond)
							}
						}
						select {
						case done <- err:
						default:
						}
						return err
					}})
				go cand.Run(ctx)
				defer func() {
					sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
					defer cancel()
					_ = cand.Shutdown(sctx)
				}()
				select {
				case err := <-done:
					if err != nil {
						t.Errorf("a healthy leader's write: %v", err)
					}
				case <-time.After(30 * time.Second):
					t.Fatal("the writes never ended")
				}
				if _, token, live := e.row(t); token != 1 || !live {
					t.Errorf("token %d, live %v; want the first term's, live", token, live)
				}
			})
		}
	}
}

// recStore wraps the real store: it installs hooks on the lease connections and records the
// lease calls' errors and durations.
type recStore struct {
	lease.Store
	db            *store.Db
	after, before func()
	mu            sync.Mutex
	pid           int32
	acquireErrs   []error
	acquired      []core.AcquireResult
	renewTook     []time.Duration
	// loseAcquire drops the reply of the next acquire that committed; loseRenews drops the reply
	// of every renewal that committed (the call reports an error), while set.
	loseAcquire, loseRenews atomic.Bool
	renewsLost              atomic.Int32
}

func newRecStore(db *store.Db, after, before func()) *recStore {
	return &recStore{Store: lease.FromDB(db), db: db, after: after, before: before}
}

func (s *recStore) OpenLeaseConn(ctx context.Context) (lease.LeaseConn, error) {
	c, err := s.db.OpenLeaseConn(ctx)
	if err != nil {
		return nil, err
	}
	c.SetLeaseHooks(s.after, s.before)
	pid, _ := c.InFlight()
	s.mu.Lock()
	s.pid = pid
	s.mu.Unlock()
	return &recConn{LeaseConn: c, s: s}, nil
}

func (s *recStore) attempts() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.acquireErrs)
}

func (s *recStore) backend() int32 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pid
}

type recConn struct {
	*store.LeaseConn
	s *recStore
}

func (c *recConn) TryAcquire(ctx context.Context, k string, h uuid.UUID, ttl time.Duration) (core.AcquireResult, error) {
	r, err := c.LeaseConn.TryAcquire(ctx, k, h, ttl)
	if err == nil && r.Acquired && c.s.loseAcquire.CompareAndSwap(true, false) {
		r, err = core.AcquireResult{}, errors.New("store: lease commit: reply lost (test)")
	}
	c.s.mu.Lock()
	c.s.acquireErrs = append(c.s.acquireErrs, err)
	c.s.acquired = append(c.s.acquired, r)
	c.s.mu.Unlock()
	return r, err
}

func (c *recConn) Renew(ctx context.Context, f core.Fence, ttl time.Duration) (time.Time, time.Time, bool, error) {
	start := time.Now()
	e, p, ok, err := c.LeaseConn.Renew(ctx, f, ttl)
	if err == nil && ok && c.s.loseRenews.Load() {
		c.s.renewsLost.Add(1)
		e, p, ok, err = time.Time{}, time.Time{}, false, errors.New("store: lease commit: reply lost (test)")
	}
	c.s.mu.Lock()
	c.s.renewTook = append(c.s.renewTook, time.Since(start))
	c.s.mu.Unlock()
	return e, p, ok, err
}

// running is a Lease running on its own context.
type running struct {
	l      *lease.Lease
	cancel context.CancelFunc
	done   chan struct{}
}

func run(s lease.Store, holder uuid.UUID, p lease.Params) *running {
	l := lease.New(s, key, holder, p, lease.Options{Logger: quiet()})
	ctx, cancel := context.WithCancel(context.Background())
	r := &running{l: l, cancel: cancel, done: make(chan struct{})}
	go func() { defer close(r.done); l.Run(ctx) }()
	return r
}

func (r *running) stop() {
	ctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
	_ = r.l.Release(ctx)
	cancel()
	r.cancel()
	<-r.done
}

var defaults = lease.Params{TTL: 15 * time.Second, Renew: 5 * time.Second, Poll: 2 * time.Second}

// TestLeaseRenewKeepsToken is itest:lease-renew-keeps-token (T06-015).
func TestLeaseRenewKeepsToken(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := setup(t, c)
			ctx := itestCtx(t)
			// (a) 12 renewals, one token.
			h := uuid.New()
			r := run(lease.FromDB(e.db), h, lease.Params{TTL: 6 * time.Second, Renew: 250 * time.Millisecond, Poll: 500 * time.Millisecond})
			stopProgress := make(chan struct{})
			go func() {
				for {
					select {
					case <-stopProgress:
						return
					case <-time.After(100 * time.Millisecond):
						r.l.Progress()
					}
				}
			}()
			deadline := time.Now().Add(20 * time.Second)
			seen := map[string]bool{}
			var token int64 = -1
			for len(seen) < 13 && time.Now().Before(deadline) {
				rows, err := e.super.Rows("SELECT holder::text, fencing::text, renewed_at::text FROM job_leases WHERE job_key = $1", key)
				if err != nil {
					t.Fatal(err)
				}
				if rows[0][0] == h.String() {
					f, _ := strconv.ParseInt(rows[0][1], 10, 64)
					if token < 0 {
						token = f
					} else if f != token {
						t.Fatalf("token changed from %d to %d on renewal", token, f)
					}
					seen[rows[0][2]] = true
				}
				time.Sleep(20 * time.Millisecond)
			}
			close(stopProgress)
			if len(seen) < 13 {
				t.Fatalf("%d renewed_at values (acquisition + renewals), want 13", len(seen))
			}
			if cur, ok := r.l.Current(); !ok || cur.Token != token {
				t.Errorf("Current() = %+v %v, want token %d", cur, ok, token)
			}
			r.stop()

			// (b) A write spanning a renewal commits; the renewal waits for it.
			e.waitExpired(t)
			conn, err := e.db.OpenLeaseConn(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			a := uuid.New()
			res, err := conn.TryAcquire(ctx, key, a, 15*time.Second)
			if err != nil || !res.Acquired {
				t.Fatalf("acquire: %+v %v", res, err)
			}
			f := core.Fence{JobKey: key, Holder: a, Token: res.Row.Fencing}
			inside, let := make(chan struct{}), make(chan struct{})
			txErr := make(chan error, 1)
			go func() {
				txErr <- e.db.FencedTx(ctx, e.org, f, func(ctx context.Context, tx *store.OrgTx) error {
					if err := e.probe(a, f.Token, 1)(ctx, tx); err != nil {
						return err
					}
					close(inside)
					<-let
					return nil
				})
			}()
			<-inside
			type renewed struct {
				exp time.Time
				ok  bool
				err error
			}
			out := make(chan renewed, 1)
			go func() {
				exp, _, ok, err := conn.Renew(ctx, f, 15*time.Second)
				out <- renewed{exp, ok, err}
			}()
			time.Sleep(200 * time.Millisecond)
			select {
			case <-out:
				t.Fatal("the renewal returned while the write held the guard")
			default:
			}
			if n := e.lockWaiters(t); n < 1 {
				t.Errorf("%d lock waiters, want the renewal", n)
			}
			close(let)
			if err := <-txErr; err != nil {
				t.Fatalf("the write spanning the renewal: %v", err)
			}
			got := <-out
			if got.err != nil || !got.ok || !got.exp.After(res.Row.ExpiresAt) {
				t.Errorf("renewal = %+v, want ok with an expiry after %v", got, res.Row.ExpiresAt)
			}
			if _, tok, _ := e.row(t); tok != f.Token {
				t.Errorf("token %d after the renewal, want %d", tok, f.Token)
			}
			if n := e.count(t, f.Token); n != 1 {
				t.Errorf("%d rows with the token, want 1 (the write committed)", n)
			}
		})
	}
}

// TestShutdownTerminatesHeldCommit (§4.3, ADR-0073 §9): an acquire whose UPDATE ran but has not
// committed is terminated by Release; its late COMMIT fails and never wins.
func TestShutdownTerminatesHeldCommit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := setup(t, c)
			held, let := make(chan struct{}), make(chan struct{})
			var once sync.Once
			sa := newRecStore(e.db, nil, func() {
				once.Do(func() {
					close(held)
					<-let
				})
			})
			a := uuid.New()
			ra := run(sa, a, defaults)
			defer func() { ra.cancel(); <-ra.done }()
			select {
			case <-held:
			case <-time.After(10 * time.Second):
				t.Fatal("A's acquire never reached COMMIT")
			}
			pid := sa.backend()
			b := uuid.New()
			rb := run(lease.FromDB(e.db), b, defaults)
			defer rb.stop()
			time.Sleep(300 * time.Millisecond) // B's first attempt waits on A's row lock

			// Poll the committed row every 10 ms from now on.
			var sawA atomic.Bool
			var bAt atomic.Int64
			stopPoll := make(chan struct{})
			pollDone := make(chan struct{})
			poller := storetest.OpenSession(t, e.tdb.SuperURL)
			t0 := time.Now()
			go func() {
				defer close(pollDone)
				for {
					select {
					case <-stopPoll:
						return
					default:
					}
					rows, err := poller.Rows("SELECT holder::text FROM job_leases WHERE job_key = $1", key)
					if err == nil && len(rows) == 1 {
						if rows[0][0] == a.String() {
							sawA.Store(true)
						}
						if rows[0][0] == b.String() && bAt.Load() == 0 {
							bAt.Store(int64(time.Since(t0)))
						}
					}
					time.Sleep(10 * time.Millisecond)
				}
			}()
			rctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
			relErr := make(chan error, 1)
			go func() { relErr <- ra.l.Release(rctx) }()
			gone := time.Duration(0)
			for time.Since(t0) < time.Second {
				if e.super.String("SELECT count(*)::text FROM pg_stat_activity WHERE pid = $1", pid) == "0" {
					gone = time.Since(t0)
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
			if gone == 0 || gone > 300*time.Millisecond {
				t.Errorf("A's backend gone after %v, want ≤ 300ms", gone)
			}
			if err := <-relErr; err != nil {
				t.Errorf("Release: %v", err)
			}
			cancel()
			time.Sleep(1500*time.Millisecond - time.Since(t0))
			close(let)
			time.Sleep(time.Second)
			close(stopPoll)
			<-pollDone
			if sawA.Load() {
				t.Error("the committed row showed A's holder")
			}
			if at := time.Duration(bAt.Load()); at == 0 || at > 2*time.Second {
				t.Errorf("B held the lease after %v, want ≤ 2s", at)
			}
			sa.mu.Lock()
			errs := append([]error(nil), sa.acquireErrs...)
			sa.mu.Unlock()
			if len(errs) == 0 || errs[0] == nil {
				t.Errorf("A's acquire errors %v, want the late COMMIT to fail", errs)
			}
			select {
			case tm := <-ra.l.Terms():
				t.Errorf("A started a Term: %+v", tm.Fence)
			default:
			}
		})
	}
}

// TestShutdownRightAfterAcquireSent (§4.3): Release right after the acquire UPDATE ran never
// leaves A holding a live lease, 20 times over.
func TestShutdownRightAfterAcquireSent(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := setup(t, c)
			for i := range 20 {
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE job_leases SET holder = '00000000-0000-0000-0000-000000000000', expires_at = '-infinity' WHERE job_key = $1", key)
				ran := make(chan struct{}, 1)
				sa := newRecStore(e.db, func() {
					select {
					case ran <- struct{}{}:
					default:
					}
				}, nil)
				a, b := uuid.New(), uuid.New()
				ra := run(sa, a, defaults)
				select {
				case <-ran:
				case <-time.After(10 * time.Second):
					t.Fatalf("run %d: A's acquire never ran", i)
				}
				t0 := time.Now()
				rb := run(lease.FromDB(e.db), b, defaults)
				rctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
				if err := ra.l.Release(rctx); err != nil {
					t.Errorf("run %d: Release: %v", i, err)
				}
				cancel()
				if took := time.Since(t0); took > 1200*time.Millisecond {
					t.Errorf("run %d: Release took %v", i, took)
				}
				if h, _, live := e.row(t); h == a.String() && live {
					t.Errorf("run %d: A holds a live lease after Release", i)
				}
				var holder string
				for time.Since(t0) < 2*time.Second {
					if holder, _, _ = e.row(t); holder == b.String() {
						break
					}
					time.Sleep(10 * time.Millisecond)
				}
				if holder != b.String() {
					t.Errorf("run %d: holder %s 2 s after t0, want B", i, holder)
				}
				ra.cancel()
				<-ra.done
				rb.stop()
			}
		})
	}
}

// TestOffsetUnaffectedByLockWait (ADR-0073 §7): a renewal that waits on a guard's share lock does
// not move the clock offset.
func TestOffsetUnaffectedByLockWait(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := setup(t, c)
			ctx := itestCtx(t)
			s := newRecStore(e.db, nil, nil)
			h := uuid.New()
			r := run(s, h, lease.Params{TTL: 6 * time.Second, Renew: 200 * time.Millisecond, Poll: 500 * time.Millisecond})
			defer r.stop()
			stop := make(chan struct{})
			defer close(stop)
			go func() {
				for {
					select {
					case <-stop:
						return
					case <-time.After(100 * time.Millisecond):
						r.l.Progress()
					}
				}
			}()
			var f core.Fence
			deadline := time.Now().Add(10 * time.Second)
			for {
				var ok bool
				if f, ok = r.l.Current(); ok {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("never led")
				}
				time.Sleep(20 * time.Millisecond)
			}
			time.Sleep(time.Second)
			before := r.l.Clock().Offset()
			// Start right after a renewal so the next one waits for most of the 1.8 s hold.
			s.mu.Lock()
			n0 := len(s.renewTook)
			s.mu.Unlock()
			for {
				s.mu.Lock()
				n := len(s.renewTook)
				s.mu.Unlock()
				if n > n0 {
					break
				}
				time.Sleep(2 * time.Millisecond)
			}
			if err := e.db.FencedTx(ctx, e.org, f, func(ctx context.Context, tx *store.OrgTx) error {
				time.Sleep(1800 * time.Millisecond)
				return nil
			}); err != nil {
				t.Fatalf("FencedTx: %v", err)
			}
			time.Sleep(time.Second)
			s.mu.Lock()
			longest := time.Duration(0)
			for _, d := range s.renewTook {
				longest = max(longest, d)
			}
			s.mu.Unlock()
			if longest < 1500*time.Millisecond {
				t.Errorf("longest renewal %v, want ≥ 1.5s (it waited on the share lock)", longest)
			}
			after := r.l.Clock().Offset()
			if d := after - before; d > 50*time.Millisecond || d < -50*time.Millisecond {
				t.Errorf("offset moved from %v to %v across the lock wait", before, after)
			}
		})
	}
}

// listenerPID returns the backend running LISTEN dash_alerting_lease in the test database, or "0".
func (e *env) listenerPID(t *testing.T) string {
	t.Helper()
	return e.super.String(`SELECT COALESCE(max(pid), 0)::text FROM pg_stat_activity
		WHERE datname = $1 AND query = 'LISTEN dash_alerting_lease'`, e.tdb.Name)
}

// holdForOther marks the lease held for an hour by another holder.
func (e *env) holdForOther(t *testing.T) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE job_leases SET holder = gen_random_uuid(), fencing = fencing + 1, expires_at = now() + interval '1 hour' WHERE job_key = $1", key)
}

// free releases the lease, with or without a NOTIFY.
func (e *env) free(t *testing.T, notify bool) {
	t.Helper()
	storetest.Exec(t, e.tdb.SuperURL, "UPDATE job_leases SET expires_at = '-infinity' WHERE job_key = $1", key)
	if notify {
		storetest.Exec(t, e.tdb.SuperURL, "NOTIFY dash_alerting_lease, 'alerting/leader'")
	}
}

func waitLeading(t *testing.T, l *lease.Lease, within time.Duration) (core.Fence, time.Duration) {
	t.Helper()
	start := time.Now()
	for {
		if f, ok := l.Current(); ok {
			return f, time.Since(start)
		}
		if time.Since(start) > within {
			t.Fatalf("not leading after %v", within)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// waitStandby waits until the candidate listens and has attempted at least twice (its first
// attempt and the one LISTEN's ready signal triggers).
func waitStandby(t *testing.T, e *env, s *recStore) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for e.listenerPID(t) == "0" || s.attempts() < 2 {
		if time.Now().After(deadline) {
			t.Fatal("the candidate never listened and attempted")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

var standbyParams = lease.Params{TTL: 15 * time.Second, Renew: 5 * time.Second, Poll: 10 * time.Second}

// TestNotifyDuringCommit (#586): a NOTIFY that arrives after the acquire statement ran does not
// cancel its COMMIT: that attempt itself acquires, and the candidate leads within 2 s.
func TestNotifyDuringCommit(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := setup(t, c)
			e.holdForOther(t)
			var armed atomic.Bool
			sa := newRecStore(e.db, nil, func() {
				if armed.CompareAndSwap(true, false) {
					// A second NOTIFY reaches the candidate now, between its UPDATE and COMMIT.
					storetest.Exec(t, e.tdb.SuperURL, "NOTIFY dash_alerting_lease, 'alerting/leader'")
					time.Sleep(200 * time.Millisecond)
				}
			})
			ra := run(sa, uuid.New(), standbyParams)
			defer ra.stop()
			waitStandby(t, e, sa)
			n0 := sa.attempts()
			armed.Store(true)
			e.free(t, true)
			f, took := waitLeading(t, ra.l, 2*time.Second)
			t.Logf("led %v after the release", took)
			sa.mu.Lock()
			res, err := sa.acquired[n0], sa.acquireErrs[n0]
			sa.mu.Unlock()
			if err != nil || !res.Acquired || res.Row.Fencing != f.Token {
				t.Errorf("the attempt notified at COMMIT returned %+v, %v; want it to acquire token %d", res, err, f.Token)
			}
			if _, tok, _ := e.row(t); tok != f.Token {
				t.Errorf("row token %d, want %d", tok, f.Token)
			}
		})
	}
}

// TestAdoptOwnLease (#586): an acquire that committed but whose reply was lost is adopted by the
// next attempt with its token unchanged; another holder never adopts a live lease.
func TestAdoptOwnLease(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := setup(t, c)
			e.holdForOther(t)
			conn, err := e.db.OpenLeaseConn(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			if r, err := conn.TryAcquire(itestCtx(t), key, uuid.New(), 15*time.Second); err != nil || r.Acquired || r.Adopted {
				t.Fatalf("another holder's attempt = %+v, %v; want not acquired", r, err)
			}
			e.free(t, false)
			sa := newRecStore(e.db, nil, nil)
			sa.loseAcquire.Store(true)
			a := uuid.New()
			ra := run(sa, a, defaults)
			defer ra.stop()
			f, took := waitLeading(t, ra.l, 5*time.Second)
			t.Logf("adopted after %v", took)
			sa.mu.Lock()
			first, adopt := sa.acquireErrs[0], sa.acquired[len(sa.acquired)-1]
			sa.mu.Unlock()
			if first == nil {
				t.Fatal("the first attempt's reply was not dropped")
			}
			if !adopt.Adopted || adopt.Row.Fencing != f.Token {
				t.Errorf("leading attempt %+v, want the adoption of token %d", adopt, f.Token)
			}
			if h, tok, live := e.row(t); h != a.String() || tok != f.Token || !live {
				t.Errorf("row %s token %d live %v, want A with token %d (no second increment)", h, tok, live, f.Token)
			}
		})
	}
}

// TestStepDownNotResumed (#586): renewals whose replies are lost (they committed), or a wedged
// scheduler, end the term; the holder never adopts that term's lease again, releases it, and a
// standby leads within the TTL.
func TestStepDownNotResumed(t *testing.T) {
	for _, mode := range []string{"renew-reply-lost", "wedged"} {
		for _, c := range storetest.Clusters(t) {
			t.Run(mode+"/"+c.Name, func(t *testing.T) {
				e := setup(t, c)
				sa := newRecStore(e.db, nil, nil)
				a := uuid.New()
				p := lease.Params{TTL: 6 * time.Second, Renew: time.Second, Poll: 2 * time.Second}
				ra := run(sa, a, p)
				defer ra.stop()
				progress := make(chan struct{})
				var stopOnce sync.Once
				stopProgress := func() { stopOnce.Do(func() { close(progress) }) }
				defer stopProgress()
				go func() {
					for {
						select {
						case <-progress:
							return
						case <-time.After(100 * time.Millisecond):
							ra.l.Progress()
						}
					}
				}()
				f, _ := waitLeading(t, ra.l, 5*time.Second)
				sb := newRecStore(e.db, nil, nil)
				b := uuid.New()
				rb := run(sb, b, standbyParams)
				defer rb.stop()
				waitStandby(t, e, sb)
				stopProgress() // the scheduler wedges
				if mode == "renew-reply-lost" {
					sa.loseRenews.Store(true)
				}
				var down time.Time
				deadline := time.Now().Add(20 * time.Second)
				for {
					if _, ok := ra.l.Current(); !ok {
						down = time.Now()
						break
					}
					if time.Now().After(deadline) {
						t.Fatal("A never stepped down")
					}
					time.Sleep(10 * time.Millisecond)
				}
				if mode == "renew-reply-lost" && sa.renewsLost.Load() == 0 {
					t.Fatal("no renewal committed with a lost reply")
				}
				var bAt, bLocalAt time.Duration
				var bCur core.Fence
				for time.Since(down) < p.TTL+2*time.Second {
					if cur, ok := ra.l.Current(); ok {
						t.Fatalf("A leads again (token %d) after its step-down", cur.Token)
					}
					if h, _, _ := e.row(t); h == b.String() && bAt == 0 {
						bAt = time.Since(down)
					}
					if cur, ok := rb.l.Current(); ok && bLocalAt == 0 {
						bCur, bLocalAt = cur, time.Since(down)
					}
					time.Sleep(10 * time.Millisecond)
				}
				t.Logf("%s: B led %v after A stepped down", mode, bAt)
				if bAt == 0 || bAt > p.TTL {
					t.Errorf("B led after %v (0 = never), want within the TTL (%v)", bAt, p.TTL)
				}
				if h, tok, _ := e.row(t); h != b.String() || tok != f.Token+1 {
					t.Errorf("row %s token %d, want B with token %d", h, tok, f.Token+1)
				}
				// B leads with a local term, not only the row (#587 review): its Current is the
				// term of token f + 1, held by B, within the TTL of A's step-down.
				if bLocalAt == 0 || bLocalAt > p.TTL || bCur.Token != f.Token+1 || bCur.Holder != b {
					t.Errorf("B's local term %+v after %v (0 = never), want token %d held by B within the TTL", bCur, bLocalAt, f.Token+1)
				}
			})
		}
	}
}

// TestReadyRecoversLostNotify (#586): a release NOTIFY sent strictly while the candidate's
// listener is disconnected is lost; the ready signal on reconnect makes the candidate try, and it
// leads long before its next poll (7.5 s or more).
func TestReadyRecoversLostNotify(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := setup(t, c)
			e.holdForOther(t)
			sb := newRecStore(e.db, nil, nil)
			rb := run(sb, uuid.New(), standbyParams)
			defer rb.stop()
			waitStandby(t, e, sb)
			pid := e.listenerPID(t)
			storetest.Exec(t, e.tdb.SuperURL, "SELECT pg_terminate_backend($1::int)", pid)
			deadline := time.Now().Add(5 * time.Second)
			for e.listenerPID(t) != "0" {
				if time.Now().After(deadline) {
					t.Fatal("the listener never went away")
				}
				time.Sleep(5 * time.Millisecond)
			}
			t0 := time.Now()
			n := sb.attempts()
			e.free(t, true) // nobody listens: this NOTIFY is lost
			if p := e.listenerPID(t); p != "0" {
				t.Fatalf("a listener (%s) was back before the NOTIFY; the test needs it down", p)
			}
			f, _ := waitLeading(t, rb.l, 5*time.Second)
			took := time.Since(t0)
			t.Logf("led %v after the lost NOTIFY (token %d)", took, f.Token)
			if took > 5*time.Second {
				t.Errorf("led after %v: at the poll, not through the ready signal", took)
			}
			if p := e.listenerPID(t); p == "0" || p == pid {
				t.Errorf("listener %s after the recovery (was %s), want a new one", p, pid)
			}
			if sb.attempts() <= n {
				t.Error("no attempt after the reconnect")
			}
		})
	}
}
