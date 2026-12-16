// Package lease holds a job lease in Postgres (ADR-0073 §2): acquisition, renewal, release and
// the candidate's schedule. The statements live in internal/store; this package owns timing and
// state. Expiry is judged by the Postgres clock only; the local deadline and every timer run on
// Options.Now (the monotonic clock in production).
package lease

import (
	"context"
	"errors"
	"log/slog"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Params are the configured lease timings (alerting.lease.*, checked by config).
type Params struct{ TTL, Renew, Poll time.Duration }

// Fixed timings (ADR-0073 §2, §7).
const (
	// Liveness: renew only while the scheduler reported progress this recently.
	Liveness = 10 * time.Second
	// DeadlineMargin: the local deadline is the last renewal's begin + TTL − DeadlineMargin.
	DeadlineMargin = 3 * time.Second
	// RenewRetry: the wait after a failed renewal.
	RenewRetry = time.Second
	// ExpiryJitter: the expiry-timed try runs 0 to ExpiryJitter after the observed expiry.
	ExpiryJitter = 100 * time.Millisecond
	// PollJitter: the poll interval varies by ±25 %.
	PollJitter = 0.25
	// ClockSamples per sampling round, and the largest round trip a kept sample may have.
	ClockSamples = 3
	MaxSampleRTT = 100 * time.Millisecond

	// acquireTimeout bounds one acquire attempt (the store also sets statement_timeout).
	acquireTimeout = 500 * time.Millisecond
	// renewTimeout bounds one renewal (and the time left to the deadline).
	renewTimeout = 2 * time.Second
	// fastRetry and fastRetries: an early try whose re-anchored expiry is already past retries
	// every 50 ms until the reported expiry + 200 ms, at most 40 times, then polls.
	fastRetry      = 50 * time.Millisecond
	fastRetrySlack = 200 * time.Millisecond
	fastRetries    = 40
	// terminateBudget bounds the shutdown's wait for an in-flight lease transaction's backend.
	terminateBudget = 300 * time.Millisecond
	// openTimeout bounds opening a lease connection (connect and the session check);
	// sampleTimeout bounds one clock sample.
	openTimeout   = 5 * time.Second
	sampleTimeout = 2 * time.Second
	// reserveBackoff and reserveBackoffMax: the release connection's reserve retries.
	// releaseOwnBudget bounds the release of a lease this process holds without a term.
	releaseOwnBudget  = time.Second
	reserveBackoff    = time.Second
	reserveBackoffMax = 30 * time.Second
)

// LeaseConn is the connection every acquire and renew runs on (store.LeaseConn).
type LeaseConn interface {
	TryAcquire(ctx context.Context, key string, holder uuid.UUID, ttl time.Duration) (core.AcquireResult, error)
	Renew(ctx context.Context, f core.Fence, ttl time.Duration) (expires, pgNow time.Time, ok bool, err error)
	InFlight() (pid int32, inFlight bool)
	Close()
}

// Reserved is the connection kept for the shutdown release (store.Reserved).
type Reserved interface {
	Release(ctx context.Context, key string, holder uuid.UUID) (bool, error)
	Terminate(ctx context.Context, pid int32) (bool, error)
	Close()
}

// Store is what the lease needs from Postgres; FromDB adapts *store.Db.
type Store interface {
	OpenLeaseConn(ctx context.Context) (LeaseConn, error)
	Release(ctx context.Context, key string, holder uuid.UUID) (bool, error)
	// YieldLease hands the live lease of f to successor (#593): vacated, only successor may acquire
	// it for ttl, and the standbys are NOTIFYed, in one transaction. false: f holds no live lease,
	// nothing changed.
	YieldLease(ctx context.Context, f core.Fence, successor uuid.UUID, ttl time.Duration) (bool, error)
	Terminate(ctx context.Context, pid int32) (bool, error)
	// Listen sends on ready each time LISTEN becomes active (also after a reconnect), and on wake
	// per NOTIFY.
	Listen(ctx context.Context, wake, ready chan<- struct{}) error
	ClockSample(ctx context.Context) (sent, received, pg time.Time, err error)
	Reserve(ctx context.Context) (Reserved, error)
}

// FromDB adapts *store.Db to Store.
func FromDB(d *store.Db) Store { return dbStore{d} }

type dbStore struct{ *store.Db }

func (s dbStore) OpenLeaseConn(ctx context.Context) (LeaseConn, error) {
	c, err := s.Db.OpenLeaseConn(ctx)
	if err != nil {
		return nil, err
	}
	return c, nil
}

func (s dbStore) Reserve(ctx context.Context) (Reserved, error) {
	r, err := s.Db.Reserve(ctx)
	if err != nil {
		return nil, err
	}
	return r, nil
}

// Reason is why a term began or ended (the reason of alerting_leadership).
type Reason string

// The reasons. Yielded is used by the PulsusDB-partition yield (#570); Refused ends a term whose
// process gave up candidacy (Refuse, #569).
const (
	ReasonAcquired Reason = "acquired"
	ReasonLost     Reason = "lost"
	ReasonReleased Reason = "released"
	ReasonFenced   Reason = "fenced"
	ReasonYielded  Reason = "yielded"
	ReasonRefused  Reason = "refused"
)

// Term is one leadership term. Ctx is cancelled when the term ends and is never reused.
type Term struct {
	Fence core.Fence
	Ctx   context.Context
}

// Options are the lease's clock, random source and logger (nil = time.Now, math/rand/v2, discard).
type Options struct {
	Now    func() time.Time
	Rand   func() float64
	Logger *slog.Logger
	// Metrics receives the lease metrics (ADR-0073 §11); nil records none.
	Metrics *Metrics
}

// yieldReq is an accepted Yield: the term's fence and the successor it names.
type yieldReq struct {
	f         core.Fence
	successor uuid.UUID
}

// term is the current term's state.
type term struct {
	fence  core.Fence
	cancel context.CancelFunc
}

// Lease is one process's candidacy for one job lease. Run owns the schedule; the other methods are
// safe from any goroutine.
type Lease struct {
	s      Store
	key    string
	holder uuid.UUID
	p      Params
	o      Options
	log    *slog.Logger
	terms  chan Term
	clock  *PGClock
	nudge  chan struct{} // wakes Run: a NOTIFY, Fenced, refusal or stop
	sample chan struct{} // triggers the sampler

	mu            sync.Mutex
	stopping      bool               // set by Release: no statement and no Term after it
	loopCancel    context.CancelFunc // cancels Run's statements, the sampler and LISTEN
	attemptCancel context.CancelFunc // the acquire attempt in flight
	wakePending   bool               // a NOTIFY arrived since the last attempt began
	conn          LeaseConn
	reserved      Reserved
	sent          bool // a lease statement was ever begun
	refused       bool // the lease connections are not session-affine: no candidacy
	cur           *term
	fenced        *core.Fence // a Fenced request for the current term
	yielding      *yieldReq   // an accepted Yield of the current term (#593)
	lastProgress  time.Time
	reserveWarned bool // alerting_lease_reserve_failed logged since the last success

	// Owned by Run's goroutine: the highest token this process ran a term with, and the hold-off
	// after the last term, in TTLs: 1 after losing it at its local deadline, 2 after a yield (D9:
	// with one, the yielder would race the reopen when its successor's handoff lapses); 0 none.
	highest int64
	heldOff int
}

// New returns a lease for key held as holder (unique per process).
func New(s Store, key string, holder uuid.UUID, p Params, o Options) *Lease {
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.Rand == nil {
		o.Rand = rand.Float64 //nolint:gosec // jitter, not security
	}
	logger := o.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return &Lease{s: s, key: key, holder: holder, p: p, o: o, log: logger, terms: make(chan Term, 1),
		clock: newPGClock(o.Now), nudge: make(chan struct{}, 1), sample: make(chan struct{}, 1)}
}

// Terms delivers one Term per acquisition (buffered 1; an unread ended term is replaced).
func (l *Lease) Terms() <-chan Term { return l.terms }

// Clock returns the Postgres clock the sampler keeps.
func (l *Lease) Clock() *PGClock { return l.clock }

// Progress records that the scheduler made progress; renewal is gated on it (Liveness).
func (l *Lease) Progress() {
	l.mu.Lock()
	l.lastProgress = l.o.Now()
	l.mu.Unlock()
}

// Current returns the current term's fence while this process leads.
func (l *Lease) Current() (core.Fence, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.cur == nil {
		return core.Fence{}, false
	}
	return l.cur.fence, true
}

// Yield asks the lease loop to end term f with reason yielded and hand the lease to successor
// (#593, ADR-0073 §8, §11): the loop runs YieldLease (only successor may acquire for one TTL, the
// standbys are NOTIFYed), then makes no acquire attempt, NOTIFY included, for 2·TTL. Under the
// lease's mutex it requires f to be the current term's fence, no Release or refusal, a successor
// other than the nil id and this holder, and still() true (the PulsusDB health re-check, which
// takes only its own lock); otherwise it returns false and changes nothing. It is asynchronous:
// the term ends on Run's goroutine.
func (l *Lease) Yield(f core.Fence, successor uuid.UUID, still func() bool) bool {
	l.mu.Lock()
	ok := l.cur != nil && l.cur.fence == f && !l.stopping && !l.refused && successor != uuid.Nil && successor != l.holder && still()
	if ok {
		l.yielding = &yieldReq{f: f, successor: successor}
	}
	l.mu.Unlock()
	if ok {
		l.poke()
	}
	return ok
}

// Refused reports whether candidacy ended for the process lifetime (Refuse, or the session
// refusal).
func (l *Lease) Refused() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.refused
}

// Fenced reports that a write with f failed its guard. The term steps down with reason fenced
// only if f is the current fence; an older term's fence is ignored.
func (l *Lease) Fenced(f core.Fence) {
	l.mu.Lock()
	if l.cur != nil && l.cur.fence == f {
		l.fenced = &f
	}
	l.mu.Unlock()
	l.poke()
}

func (l *Lease) poke() {
	select {
	case l.nudge <- struct{}{}:
	default:
	}
}

// again handles LISTEN becoming active: one more attempt after the one in flight (if any), which
// is not cancelled. A NOTIFY sent before LISTEN was active is thereby not lost; cancelling the
// attempt could abort it after its COMMIT, leaving this process holding a lease it does not know.
func (l *Lease) again() {
	l.mu.Lock()
	l.wakePending = true
	l.mu.Unlock()
	l.poke()
}

// preempt handles a NOTIFY: an acquire attempt in flight is cancelled and a new one starts at once.
func (l *Lease) preempt() {
	l.mu.Lock()
	l.wakePending = true
	if l.attemptCancel != nil {
		l.attemptCancel()
	}
	l.mu.Unlock()
	l.poke()
}

func (l *Lease) logLeadership(f core.Fence, r Reason) {
	l.log.Info("alerting_leadership", "job", l.key, "token", f.Token, "reason", string(r), "holder", l.holder.String())
	l.o.Metrics.changed(r)
}

// stepDown ends the current term with reason r.
func (l *Lease) stepDown(r Reason) {
	l.mu.Lock()
	t := l.cur
	l.cur, l.fenced, l.yielding = nil, nil, nil
	l.o.Metrics.notLeading()
	l.mu.Unlock()
	if t != nil {
		t.cancel()
		l.logLeadership(t.fence, r)
	}
}

// refuse stops candidacy for the process lifetime: the lease connections are not session-affine.
func (l *Lease) refuse() {
	// refused is set and any installed term is taken under one lock: lead installs a term only
	// while refused is unset, so no term survives a refusal.
	l.mu.Lock()
	already := l.refused
	l.refused = true
	t := l.cur
	l.cur, l.fenced, l.yielding = nil, nil, nil
	l.o.Metrics.notLeading()
	l.mu.Unlock()
	if t != nil {
		t.cancel()
		l.logLeadership(t.fence, ReasonLost)
	}
	if already {
		return
	}
	l.log.Error("alerting_lease_needs_session_connection", "job", l.key,
		"hint", "alerting.lease.dsn_ref must reach Postgres directly or through a session-mode pooler")
	l.poke()
}

func (l *Lease) state() (stopping, refused bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.stopping, l.refused
}

// Run runs the lease loop until ctx ends or Release stops it. It never releases the lease.
func (l *Lease) Run(ctx context.Context) {
	loopCtx, cancel := context.WithCancel(ctx)
	l.mu.Lock()
	if l.stopping {
		l.mu.Unlock()
		cancel()
		return
	}
	l.loopCancel = cancel
	l.mu.Unlock()
	var wg sync.WaitGroup
	defer func() {
		cancel()
		wg.Wait()
		l.stepDownQuiet()
		l.mu.Lock()
		conn := l.conn
		var r Reserved
		if !l.stopping {
			r, l.reserved = l.reserved, nil
		}
		l.mu.Unlock()
		if conn != nil {
			conn.Close()
		}
		if r != nil {
			r.Close()
		}
	}()
	wg.Go(func() { l.sampler(loopCtx) })
	if !l.open(loopCtx, &wg) {
		<-loopCtx.Done()
		return
	}
	l.loop(loopCtx)
}

// stepDownQuiet ends a term when Run exits on its context (process exit, no reason logged).
func (l *Lease) stepDownQuiet() {
	l.mu.Lock()
	t := l.cur
	l.cur = nil
	l.o.Metrics.notLeading()
	l.mu.Unlock()
	if t != nil {
		t.cancel()
	}
}

// open opens the lease connection, the reserved release connection and LISTEN, in that order.
// It returns false when candidacy is refused or ctx ended.
func (l *Lease) open(ctx context.Context, wg *sync.WaitGroup) bool {
	failing := false
	for {
		octx, cancel := context.WithTimeout(ctx, openTimeout)
		conn, err := l.s.OpenLeaseConn(octx)
		cancel()
		if err == nil {
			l.mu.Lock()
			l.conn = conn
			l.mu.Unlock()
			break
		}
		if ctx.Err() != nil {
			return false
		}
		if errors.Is(err, core.ErrNeedsSession) {
			l.refuse()
			return false
		}
		if !failing {
			l.log.Warn("alerting_lease_unavailable", "job", l.key, "error", err.Error())
			failing = true
		}
		if !l.sleep(ctx, l.o.Now().Add(l.pollInterval())) {
			return false
		}
	}
	// The release connection is reserved in the background: a stalled or failing Reserve never
	// holds back an acquisition or a NOTIFY. Until it exists, Release uses a pool connection.
	wg.Go(func() { l.reserver(ctx) })
	wake, ready := make(chan struct{}, 1), make(chan struct{}, 1)
	wg.Go(func() {
		if err := l.s.Listen(ctx, wake, ready); errors.Is(err, core.ErrNeedsSession) {
			l.refuse()
		}
	})
	wg.Go(func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-wake:
				l.preempt()
			case <-ready:
				l.again()
			}
		}
	})
	return true
}

// reserver reserves the release connection, retrying with a backoff of 1 s doubling to 30 s,
// until it holds one, the lease stops or candidacy is refused. It runs beside the lease loop.
func (l *Lease) reserver(ctx context.Context) {
	backoff := reserveBackoff
	for {
		l.mu.Lock()
		done := l.reserved != nil || l.stopping || l.refused
		l.mu.Unlock()
		if done || !l.reserve(ctx) {
			return
		}
		l.mu.Lock()
		done = l.reserved != nil
		l.mu.Unlock()
		if done {
			return
		}
		t := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-t.C:
		}
		backoff = min(2*backoff, reserveBackoffMax)
	}
}

// reserve makes one attempt to take the release connection. A failure other than the session
// check is logged once per change to failing. It returns false when retrying is pointless (ctx
// ended, refused, or stopping).
func (l *Lease) reserve(ctx context.Context) bool {
	rctx, cancel := context.WithTimeout(ctx, openTimeout)
	r, err := l.s.Reserve(rctx)
	cancel()
	if errors.Is(err, core.ErrNeedsSession) {
		l.refuse()
		return false
	}
	if err != nil {
		l.mu.Lock()
		warn := !l.reserveWarned && ctx.Err() == nil
		l.reserveWarned = true
		l.mu.Unlock()
		if warn {
			l.log.Warn("alerting_lease_reserve_failed", "job", l.key, "error", err.Error())
		}
		return ctx.Err() == nil
	}
	l.mu.Lock()
	l.reserveWarned = false
	if l.stopping {
		l.mu.Unlock()
		r.Close()
		return false
	}
	l.reserved = r
	l.mu.Unlock()
	return true
}

// sleep waits until t (on Options.Now) or a nudge; false when ctx ended.
func (l *Lease) sleep(ctx context.Context, t time.Time) bool {
	d := t.Sub(l.o.Now())
	if d <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
	case <-l.nudge:
	}
	return true
}

func (l *Lease) pollInterval() time.Duration {
	return time.Duration(float64(l.p.Poll) * (1 + PollJitter*(2*l.o.Rand()-1)))
}

func (l *Lease) triggerSample() {
	select {
	case l.sample <- struct{}{}:
	default:
	}
}

// begin reports whether a statement may start (not stopping) and marks one as sent.
func (l *Lease) begin() (LeaseConn, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.stopping || l.refused {
		return nil, false
	}
	l.sent = true
	return l.conn, true
}

// loop is the candidate and leader schedule (plan #568 §4.1).
func (l *Lease) loop(ctx context.Context) {
	// The first attempt runs at once. LISTEN becoming active (and each reconnect) triggers one
	// more attempt, so a NOTIFY sent before LISTEN was active is not lost.
	next := l.o.Now()
	fast := 0 // consecutive fast retries
	failing := false
	uncertain := false      // an attempt failed without a recorded outcome: it may have committed
	var holdUntil time.Time // no attempt before this, after a term was lost at its deadline
	for {
		if stopping, refused := l.state(); stopping || refused {
			<-ctx.Done()
			return
		}
		if ctx.Err() != nil {
			return
		}
		if l.o.Now().Before(holdUntil) {
			// Held off after losing a term: no attempt, not even on a NOTIFY (this process's own
			// release sends one).
			l.mu.Lock()
			l.wakePending = false
			l.mu.Unlock()
			if !l.sleep(ctx, holdUntil) {
				return
			}
			continue
		}
		l.mu.Lock()
		woken := l.wakePending
		l.mu.Unlock()
		if !woken && l.o.Now().Before(next) {
			if !l.sleep(ctx, next) {
				return
			}
			continue
		}
		conn, ok := l.begin()
		if !ok {
			continue
		}
		actx, cancel := context.WithTimeout(ctx, acquireTimeout)
		l.mu.Lock()
		l.attemptCancel = cancel
		l.wakePending = false
		l.mu.Unlock()
		begin := l.o.Now()
		res, err := conn.TryAcquire(actx, l.key, l.holder, l.p.TTL)
		recv := l.o.Now()
		cancel()
		l.mu.Lock()
		l.attemptCancel = nil
		woken = l.wakePending
		stopping := l.stopping
		l.mu.Unlock()
		l.triggerSample()
		if stopping {
			continue // no Term after Release, even if the attempt acquired
		}
		poll := recv.Add(l.pollInterval())
		if err != nil {
			if errors.Is(err, core.ErrNeedsSession) {
				l.refuse()
				continue
			}
			if !woken && ctx.Err() == nil && !failing {
				l.log.Warn("alerting_lease_unavailable", "job", l.key, "error", err.Error())
				failing = true
			}
			uncertain = true
			next = poll
			if woken {
				next = recv
			}
			continue
		}
		failing = false
		if res.Acquired && res.Adopted {
			// Adopt this holder's own live lease only when it is the unrecorded outcome of an
			// earlier attempt: an attempt failed since the last recorded outcome, its token is newer
			// than any term this process ran (a stepped-down term is never resumed), and it leaves
			// room before the local deadline. Otherwise release it, so a standby can lead.
			if !uncertain || res.Row.Fencing <= l.highest || res.Row.ExpiresAt.Sub(res.Row.PGNow) <= DeadlineMargin {
				uncertain = false
				l.releaseOwn(ctx, "unadoptable", res.Row.Fencing)
				next = poll
				continue
			}
		}
		uncertain = false
		if res.Acquired {
			fast = 0
			if !l.lead(ctx, res, begin, recv) {
				return
			}
			next = l.o.Now().Add(l.pollInterval())
			if l.heldOff > 0 {
				holdUntil = l.o.Now().Add(time.Duration(l.heldOff) * l.p.TTL)
				l.heldOff = 0
				next = holdUntil
			}
			continue
		}
		next = poll
		if woken {
			next = recv
			continue
		}
		// A burst of fast retries ends whenever the schedule returns to polling (or to an expiry
		// timer): the cap of 40 holds per burst, and a later expiry may start a new one.
		d := res.Row.ExpiresAt.Sub(res.Row.PGNow)
		if res.Row.ExpiresAt.IsZero() || res.Row.PGNow.IsZero() || d <= 0 {
			fast = 0
			continue
		}
		// The expiry-timed try, anchored before BEGIN: never later than the true expiry.
		if anchored := begin.Add(d); anchored.After(recv) {
			fast = 0
			if anchored.Before(poll) {
				next = anchored.Add(time.Duration(l.o.Rand() * float64(ExpiryJitter)))
			}
		} else if retryUntil := recv.Add(d + fastRetrySlack); recv.Before(retryUntil) && fast < fastRetries {
			fast++
			next = recv.Add(fastRetry)
		} else {
			fast = 0 // the burst is over: poll
		}
	}
}

// lead runs one term from an acquisition: the renewals, the local deadline and the step-downs.
// It returns false when ctx ended.
func (l *Lease) lead(ctx context.Context, res core.AcquireResult, begin, recv time.Time) bool {
	f := core.Fence{JobKey: l.key, Holder: l.holder, Token: res.Row.Fencing}
	l.highest = max(l.highest, f.Token)
	tctx, tcancel := context.WithCancel(ctx)
	l.mu.Lock()
	if l.stopping || l.refused {
		// Release or a refusal came between the acquisition and here: no Term. (A refusal's
		// lease then expires; Release releases it by holder.)
		l.mu.Unlock()
		tcancel()
		return true
	}
	l.cur = &term{fence: f, cancel: tcancel}
	l.o.Metrics.leading(f.Token)
	l.fenced, l.yielding = nil, nil
	l.wakePending = false
	l.lastProgress = recv
	l.mu.Unlock()
	select {
	case l.terms <- Term{Fence: f, Ctx: tctx}:
	default:
		select {
		case <-l.terms:
		default:
		}
		l.terms <- Term{Fence: f, Ctx: tctx}
	}
	// The deadline counts from the lease's own remaining time: the TTL after an acquisition,
	// what is left of it after an adoption (which also renews at once).
	remaining := min(l.p.TTL, res.Row.ExpiresAt.Sub(res.Row.PGNow))
	deadline := begin.Add(remaining - DeadlineMargin)
	renewAt := recv.Add(l.p.Renew)
	if res.Adopted {
		renewAt = recv
		l.log.Info("alerting_leadership", "job", l.key, "token", f.Token, "reason", string(ReasonAcquired),
			"holder", l.holder.String(), "adopted", true)
		l.o.Metrics.changed(ReasonAcquired)
	} else {
		l.logLeadership(f, ReasonAcquired)
	}
	warned := false
	for {
		if ctx.Err() != nil {
			return false
		}
		l.mu.Lock()
		stopping, refused, cur := l.stopping, l.refused, l.cur
		fenced, yielding := l.fenced, l.yielding
		l.fenced = nil
		last := l.lastProgress
		l.mu.Unlock()
		if stopping || refused || cur == nil || cur.fence != f {
			return true // ended by Release or refusal
		}
		if fenced != nil && *fenced == f {
			l.stepDown(ReasonFenced)
			return true
		}
		if yielding != nil && yielding.f == f {
			// The PulsusDB-partition yield (#593 §11): end the term (its context first), hand the
			// lease to the successor with the NOTIFY (the guard's FOR SHARE makes it wait for a
			// fenced commit in flight; 1 s budget) and hold off 2·TTL. A failed statement is not
			// followed by a release by holder, which would open the lease to every candidate: the
			// lease expires within one TTL instead.
			l.stepDown(ReasonYielded)
			l.yieldOwn(ctx, f, yielding.successor)
			l.heldOff = 2
			return true
		}
		now := l.o.Now()
		if !now.Before(deadline) {
			l.stepDown(ReasonLost)
			// The database lease may outlive the term (a renewal whose reply was lost extended
			// it): release it now, and hold off one TTL so a standby takes over, rather than this
			// process (whose scheduler may be wedged) re-acquiring on its own NOTIFY.
			why := "deadline"
			if warned {
				why = "liveness"
			}
			l.releaseOwn(ctx, why, f.Token)
			l.heldOff = 1
			return true
		}
		if now.Before(renewAt) {
			wake := renewAt
			if deadline.Before(wake) {
				wake = deadline
			}
			if !l.sleep(ctx, wake) {
				return false
			}
			continue
		}
		if now.Sub(last) > Liveness {
			if !warned {
				l.log.Warn("alerting_renew_withheld", "job", l.key, "token", f.Token, "since_progress", now.Sub(last).String())
				warned = true
			}
			renewAt = renewAt.Add(l.p.Renew)
			continue
		}
		conn, ok := l.begin()
		if !ok {
			return true
		}
		rctx, cancel := context.WithTimeout(ctx, min(renewTimeout, deadline.Sub(now)))
		rbegin := l.o.Now()
		_, _, ok, err := conn.Renew(rctx, f, l.p.TTL)
		cancel()
		rrecv := l.o.Now()
		l.o.Metrics.renewed(rrecv.Sub(rbegin))
		l.triggerSample()
		if stopping, _ := l.state(); stopping {
			return true
		}
		switch {
		case errors.Is(err, core.ErrNeedsSession):
			l.refuse()
			return true
		case err != nil:
			if ctx.Err() != nil {
				return false
			}
			renewAt = rrecv.Add(RenewRetry)
		case !ok:
			l.stepDown(ReasonLost)
			return true
		default:
			deadline = rbegin.Add(l.p.TTL - DeadlineMargin)
			renewAt = rrecv.Add(l.p.Renew)
		}
	}
}

// releaseOwn releases this holder's lease outside a term, best effort within releaseOwnBudget
// (on a pool connection), and NOTIFYs the standbys. It runs on Run's goroutine and never after
// Release.
func (l *Lease) releaseOwn(ctx context.Context, why string, token int64) {
	if stopping, refused := l.state(); stopping || refused {
		return
	}
	rctx, cancel := context.WithTimeout(ctx, releaseOwnBudget)
	defer cancel()
	released, err := l.s.Release(rctx, l.key, l.holder)
	msg := ""
	if err != nil {
		msg = err.Error()
	}
	l.log.Info("alerting_lease_released_without_term", "job", l.key, "token", token, "why", why,
		"released", released, "error", msg)
}

// yieldOwn hands this term's lease to successor (YieldLease, with its NOTIFY), best effort within
// releaseOwnBudget. It runs on Run's goroutine and never after Release or a refusal.
func (l *Lease) yieldOwn(ctx context.Context, f core.Fence, successor uuid.UUID) {
	if stopping, refused := l.state(); stopping || refused {
		return
	}
	rctx, cancel := context.WithTimeout(ctx, releaseOwnBudget)
	defer cancel()
	yielded, err := l.s.YieldLease(rctx, f, successor, l.p.TTL)
	msg := ""
	if err != nil {
		msg = err.Error()
	}
	l.log.Info("alerting_lease_released_without_term", "job", l.key, "token", f.Token, "why", "yielded",
		"released", yielded, "successor", successor.String(), "error", msg)
}

// Release is the shutdown protocol (plan #568 §4.3), on the caller's goroutine under ctx's
// deadline. It sets stopping (Run starts no statement and no Term after it) and cancels Run's
// statement in flight and the sampler; if the lease connection has a transaction in flight, it
// terminates that backend and waits until it is gone (≤ 300 ms), so the transaction cannot
// commit later; then it releases by holder once and NOTIFYs. An unconfirmed termination is
// logged and the release runs anyway (the lease then expires within its TTL).
func (l *Lease) Release(ctx context.Context) error { return l.release(ctx, ReasonReleased, false) }

// Refuse ends candidacy for the process lifetime (#569): the evaluator's query source is wedged.
// It ends the term with reason refused and releases by holder through the Release path (same
// budget under ctx, termination of a lease statement in flight first), so a standby leads within
// the release handover; the lease then never acquires again, not even on a NOTIFY, like the
// session refusal. A later Release is a no-op.
func (l *Lease) Refuse(ctx context.Context, reason string) error {
	l.log.Error("alerting_lease_refused", "job", l.key, "reason", reason, "holder", l.holder.String())
	return l.release(ctx, ReasonRefused, true)
}

// release stops the lease (Release, Refuse): r is the reason logged for the term it ends.
func (l *Lease) release(ctx context.Context, r Reason, refuse bool) error {
	l.mu.Lock()
	if refuse {
		l.refused = true
	}
	if l.stopping {
		l.mu.Unlock()
		return nil
	}
	l.stopping = true
	if l.loopCancel != nil {
		l.loopCancel()
	}
	conn, res, sent, t := l.conn, l.reserved, l.sent, l.cur
	l.reserved, l.cur, l.fenced, l.yielding = nil, nil, nil, nil
	l.o.Metrics.notLeading()
	l.mu.Unlock()
	l.poke()
	if t != nil {
		t.cancel()
		l.logLeadership(t.fence, r)
	}
	if res != nil {
		defer res.Close()
	}
	if !sent {
		return nil // never sent a lease statement: nothing to release
	}
	if conn != nil {
		if pid, inFlight := conn.InFlight(); inFlight {
			tctx, cancel := context.WithTimeout(ctx, terminateBudget)
			gone, err := l.terminate(tctx, res, pid)
			cancel()
			if !gone {
				msg := ""
				if err != nil {
					msg = err.Error()
				}
				l.log.Warn("alerting_release_unconfirmed", "job", l.key, "pid", pid, "error", msg)
			}
		}
	}
	var err error
	if res != nil {
		if _, err = res.Release(ctx, l.key, l.holder); err == nil {
			return nil
		}
	}
	if ctx.Err() != nil {
		return err
	}
	_, err = l.s.Release(ctx, l.key, l.holder)
	return err
}

func (l *Lease) terminate(ctx context.Context, r Reserved, pid int32) (bool, error) {
	if r != nil {
		gone, err := r.Terminate(ctx, pid)
		if gone || ctx.Err() != nil {
			return gone, err
		}
	}
	return l.s.Terminate(ctx, pid)
}

// sampler takes ClockSamples samples after each lease statement (a non-blocking trigger) and
// every Poll; the lease loop never waits for it.
func (l *Lease) sampler(ctx context.Context) {
	every := l.p.Poll
	if every <= 0 {
		every = 2 * time.Second
	}
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-l.sample:
		case <-t.C:
		}
		samples := make([]Sample, 0, ClockSamples)
		for range ClockSamples {
			sctx, cancel := context.WithTimeout(ctx, sampleTimeout)
			sent, recv, pg, err := l.s.ClockSample(sctx)
			cancel()
			if err != nil {
				break
			}
			samples = append(samples, Sample{Sent: sent, Received: recv, PG: pg})
		}
		l.clock.Observe(samples)
		l.o.Metrics.clockOffset(l.clock.Offset())
	}
}
