// Package leader runs the alerting leader candidate (ADR-0073 §3, §9): while this process leads it
// runs one work pass every 500 ms whose writes are fenced by the term's token, it keeps this
// process's members row, and it shuts down in the order of T19-008. The work is the evaluator's
// pass (internal/alerting/eval) followed by the dispatcher's (internal/alerting/dispatch, #601)
// when delivery is enabled, as one Sequence; nil is idle. With Deps.SchedulerProgress the lease's
// liveness is the evaluator's progress (ADR-0084): only Writer.MarkProgress reports it.
package leader

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

const (
	// passEvery is the interval between work passes while leading.
	passEvery = 500 * time.Millisecond
	// heartbeatEvery is the members heartbeat interval; heartbeatTimeout bounds one heartbeat.
	heartbeatEvery   = 5 * time.Second
	heartbeatTimeout = 5 * time.Second
	// offsetWarn and offsetWarnEvery: |clock offset| above offsetWarn logs at most once a minute.
	offsetWarn      = time.Second
	offsetWarnEvery = time.Minute
	// The shutdown budget (plan #568 §4.3): the pass gets passWait to return; the release runs
	// under one deadline of releaseBudget from the start of Shutdown; the members row is deleted
	// within deleteBudget.
	passWait      = 300 * time.Millisecond
	releaseBudget = 1200 * time.Millisecond
	deleteBudget  = 2 * time.Second
)

// WorkFunc is one pass of the leader's work, given the term's Writer; nil is idle.
type WorkFunc func(ctx context.Context, w *Writer) error

// ErrNotLeader is returned by a Writer whose term has ended.
var ErrNotLeader = errors.New("leader: not leading")

// ErrNoProgress is returned by a pass that made no progress (the evaluator's state is still
// loading, #569): it is not an error and is not logged (the other errors a Sequence joined with it
// are), and the term loop does not report progress for that pass, so the liveness gate (ADR-0073
// §2) ends a term that never loads.
var ErrNoProgress = errors.New("leader: pass made no progress")

// AbdicateQuerySourceWedged is the abdication reason of a wedged query source (#569): the members
// row then carries {"querySourceWedged":true}.
const AbdicateQuerySourceWedged = "query_source_wedged"

// FencedDB runs fenced transactions (store.Db).
type FencedDB interface {
	FencedTx(ctx context.Context, org core.OrgID, f core.Fence, fn func(context.Context, *store.OrgTx) error) error
}

// MembersDB writes the members row (store.Db).
type MembersDB interface {
	Heartbeat(ctx context.Context, m core.Member) error
	DeleteMember(ctx context.Context, instance uuid.UUID) error
}

// Deps are the candidate's dependencies. Fenced and Members default to DB (tests replace them).
type Deps struct {
	DB      *store.Db
	Fenced  FencedDB
	Members MembersDB
	Lease   *lease.Lease
	Org     core.OrgID // the bootstrap organisation (D12)
	Work    WorkFunc
	Self    core.Member
	Now     func() time.Time
	Logger  *slog.Logger
	// OnTermEnd is called whenever a term this process led ends, on every exit path (the
	// dispatcher zeroes its gauges, #601); nil does nothing.
	OnTermEnd func()
	// SyncStandby reads the live members and whether Postgres has a synchronous standby (T19-019,
	// store.Db.SyncStandby); nil skips the check.
	SyncStandby func(ctx context.Context) (live int64, sync bool, err error)
	// Status reads the alerting status of an organisation (store.Db.AlertingStatus); nil is DB's.
	Status StatusDB
	// Partition is this process's PulsusDB health (#593); nil runs no yield watcher.
	Partition Partition
	// PulsusDBStats is the heartbeat's "pulsusdb" stats object (the prober's); nil writes none.
	PulsusDBStats func() map[string]any
	// HostMismatch is when a request last came with an Origin that isn't its Host (#60); nil or a zero time writes
	// nothing.
	HostMismatch func() time.Time
	// Peers reads the reachable peers; nil is DB.
	Peers PeersDB
	// Yield are the yield watcher's timings (zero fields take their defaults).
	Yield YieldParams
	// HeartbeatEvery is the members heartbeat interval; 0 is 5 s.
	HeartbeatEvery time.Duration
	// SchedulerProgress (ADR-0084): true (serve with an evaluator) → only Writer.MarkProgress
	// reports progress; false (no evaluator, harnesses) → the term loop reports it after a pass
	// that does not match ErrNoProgress.
	SchedulerProgress bool
}

// StatusDB reads the alerting status from Postgres (store.Db).
type StatusDB interface {
	AlertingStatus(ctx context.Context, org core.OrgID) (core.AlertingStatus, error)
}

// Candidate runs the term loop and the members heartbeat of one process.
type Candidate struct {
	d       Deps
	fenced  FencedDB
	members MembersDB
	log     *slog.Logger

	peers PeersDB
	beat  chan struct{} // wakes the heartbeat (Abdicate)

	mu         sync.Mutex
	shutting   bool
	wedged     bool      // abdicated for a wedged query source: members.stats records it
	abdicated  bool      // Abdicate was called: candidacy is ending for the process lifetime
	lastYield  time.Time // the last accepted yield (process lifetime, #593)
	runCancel  context.CancelFunc
	passCancel context.CancelFunc
	passDone   chan struct{} // closed when the pass in flight returns
	hbCancel   context.CancelFunc
	hbDone     chan struct{}
}

// New returns a candidate.
func New(d Deps) *Candidate {
	c := &Candidate{d: d, fenced: d.Fenced, members: d.Members, peers: d.Peers, log: d.Logger, beat: make(chan struct{}, 1)}
	if c.fenced == nil && d.DB != nil {
		c.fenced = d.DB
	}
	if c.members == nil && d.DB != nil {
		c.members = d.DB
	}
	if c.peers == nil && d.DB != nil {
		c.peers = d.DB
	}
	if c.d.HeartbeatEvery <= 0 {
		c.d.HeartbeatEvery = heartbeatEvery
	}
	c.d.Yield = c.d.Yield.withDefaults()
	if c.d.Now == nil {
		c.d.Now = time.Now
	}
	if c.log == nil {
		c.log = slog.New(slog.DiscardHandler)
	}
	return c
}

// Run runs the lease, the term loop and the heartbeat until ctx ends or Shutdown finishes.
func (c *Candidate) Run(ctx context.Context) {
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	hbCtx, hbCancel := context.WithCancel(runCtx)
	hbDone := make(chan struct{})
	c.mu.Lock()
	if c.shutting {
		c.mu.Unlock()
		hbCancel()
		return
	}
	c.runCancel, c.hbCancel, c.hbDone = cancel, hbCancel, hbDone
	c.mu.Unlock()
	var wg sync.WaitGroup
	wg.Go(func() { c.d.Lease.Run(runCtx) })
	wg.Go(func() {
		defer close(hbDone)
		c.heartbeat(hbCtx)
	})
	c.terms(runCtx)
	wg.Wait()
}

// terms runs each term the lease delivers.
func (c *Candidate) terms(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case t := <-c.d.Lease.Terms():
			c.term(t)
		}
	}
}

// term runs work passes every 500 ms while t lives. The Writer is bound to this term's fence and
// context; it never reads the lease's current fence.
func (c *Candidate) term(t lease.Term) {
	if c.d.OnTermEnd != nil {
		defer c.d.OnTermEnd()
	}
	passCtx, cancel := context.WithCancel(t.Ctx)
	defer cancel()
	c.mu.Lock()
	if c.shutting {
		c.mu.Unlock()
		return
	}
	c.passCancel = cancel
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.passCancel = nil
		c.mu.Unlock()
	}()
	if c.d.Partition != nil && c.peers != nil {
		// The PulsusDB-partition yield watcher (#593): one per term, ended with it.
		var watcher sync.WaitGroup
		watcher.Go(func() { c.watch(passCtx, t.Fence, c.d.Lease) })
		defer func() {
			cancel()
			watcher.Wait()
		}()
	}
	w := &Writer{fence: t.Fence, ctx: passCtx, db: c.fenced, lease: c.d.Lease, org: c.d.Org}
	for passCtx.Err() == nil {
		// Without SchedulerProgress, a pass not matching ErrNoProgress is progress; with it, only
		// the evaluator's Writer.MarkProgress is (ADR-0084).
		progress := !c.d.SchedulerProgress
		if c.d.Work != nil {
			done := make(chan struct{})
			c.mu.Lock()
			c.passDone = done
			c.mu.Unlock()
			err := c.d.Work(passCtx, w)
			close(done)
			c.mu.Lock()
			c.passDone = nil
			c.mu.Unlock()
			switch {
			case errors.Is(err, core.ErrFenced):
				c.d.Lease.Fenced(t.Fence)
				return
			case errors.Is(err, ErrNotLeader):
				return
			case errors.Is(err, ErrNoProgress):
				progress = false
				if other := otherErrors(err); other != nil && passCtx.Err() == nil {
					c.log.Warn("alerting_pass_failed", "token", t.Fence.Token, "error", other.Error())
				}
			case err != nil && passCtx.Err() == nil:
				c.log.Warn("alerting_pass_failed", "token", t.Fence.Token, "error", err.Error())
			}
		}
		if progress {
			c.d.Lease.Progress()
		}
		timer := time.NewTimer(passEvery)
		select {
		case <-passCtx.Done():
		case <-timer.C:
		}
		timer.Stop()
	}
}

// heartbeat upserts the members row now and every 5 s, and warns about a large clock offset and,
// once, about a missing synchronous standby (T19-019).
func (c *Candidate) heartbeat(ctx context.Context) {
	if c.members == nil {
		return
	}
	var lastWarn time.Time
	failing := false
	syncWarned := c.d.SyncStandby == nil
	t := time.NewTicker(c.d.HeartbeatEvery)
	defer t.Stop()
	for {
		self := c.d.Self
		self.Stats = c.stats()
		hctx, cancel := context.WithTimeout(ctx, heartbeatTimeout)
		err := c.members.Heartbeat(hctx, self)
		cancel()
		switch {
		case err != nil && ctx.Err() == nil && !failing:
			c.log.Warn("alerting_heartbeat_failed", "error", err.Error())
			failing = true
		case err == nil:
			failing = false
			if !syncWarned {
				syncWarned = c.checkSyncStandby(ctx)
			}
		}
		off := c.d.Lease.Clock().Offset()
		if now := c.d.Now(); (off > offsetWarn || off < -offsetWarn) && (lastWarn.IsZero() || now.Sub(lastWarn) >= offsetWarnEvery) {
			c.log.Warn("alerting_clock_offset", "offset", off.String())
			lastWarn = now
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-c.beat:
		}
	}
}

// stats is this beat's members.stats (nil: NULL): {"querySourceWedged":true} after an abdication
// for a wedged source, and the prober's object under "pulsusdb" while candidacy lasts (#593: a
// refused process cannot lead, so no peer may yield to it).
func (c *Candidate) stats() []byte {
	m := map[string]any{}
	c.mu.Lock()
	if c.wedged {
		m["querySourceWedged"] = true
	}
	abdicated := c.abdicated
	c.mu.Unlock()
	if c.d.PulsusDBStats != nil && !abdicated && (c.d.Lease == nil || !c.d.Lease.Refused()) {
		if s := c.d.PulsusDBStats(); len(s) > 0 {
			m["pulsusdb"] = s
		}
	}
	if c.d.HostMismatch != nil {
		if at := c.d.HostMismatch(); !at.IsZero() {
			m["hostMismatchAtMs"] = at.UnixMilli()
		}
	}
	if len(m) == 0 {
		return nil
	}
	b, err := json.Marshal(m)
	if err != nil {
		c.log.Warn("alerting_heartbeat_stats_failed", "error", err.Error())
		return nil
	}
	return b
}

// Abdicate ends this process's candidacy for its lifetime (#569): Lease.Refuse ends the term and
// releases the lease by holder under ctx, so a standby leads within the release handover, and the
// lease never acquires again. The members row records the reason at once (for a wedged query
// source, stats {"querySourceWedged": true}); the process keeps serving the API, and /readyz is
// unchanged (T16-039). A restart clears it.
func (c *Candidate) Abdicate(ctx context.Context, reason string) error {
	c.mu.Lock()
	c.abdicated = true
	if reason == AbdicateQuerySourceWedged {
		c.wedged = true
	}
	c.mu.Unlock()
	select {
	case c.beat <- struct{}{}:
	default:
	}
	return c.d.Lease.Refuse(ctx, reason)
}

// Shutdown is the serve drain's alerting step (T19-008, ADR-0073 §9), run beside the HTTP
// drain: cancel the pass in flight and wait up to 300 ms for it; release the lease under one
// deadline of 1.2 s from the call (Lease.Release terminates a lease transaction in flight
// first); then stop the heartbeat, delete the members row, and end Run.
func (c *Candidate) Shutdown(ctx context.Context) error {
	relCtx, cancelRel := context.WithTimeout(ctx, releaseBudget)
	defer cancelRel()
	c.mu.Lock()
	c.shutting = true
	passCancel, passDone := c.passCancel, c.passDone
	c.mu.Unlock()
	if passCancel != nil {
		passCancel()
	}
	if passDone != nil {
		timer := time.NewTimer(passWait)
		select {
		case <-passDone:
		case <-timer.C:
			c.log.Warn("alerting_pass_ignored_cancel", "waited", passWait.String())
		}
		timer.Stop()
	}
	err := c.d.Lease.Release(relCtx)
	if err != nil {
		c.log.Warn("alerting_release_failed", "error", err.Error())
	}
	c.mu.Lock()
	hbCancel, hbDone, runCancel := c.hbCancel, c.hbDone, c.runCancel
	c.mu.Unlock()
	if hbCancel != nil {
		hbCancel()
		<-hbDone
	}
	if c.members != nil {
		dctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), deleteBudget)
		if derr := c.members.DeleteMember(dctx, c.d.Self.Instance); derr != nil {
			c.log.Warn("alerting_member_delete_failed", "error", derr.Error())
		}
		cancel()
	}
	if runCancel != nil {
		runCancel()
	}
	return err
}

// Sequence runs fs in order as one pass (#601: the evaluator, then the dispatcher). A fenced or
// ended term (core.ErrFenced, ErrNotLeader) stops it at once and is returned. Any other error,
// and ErrNoProgress, lets the rest run. When any step made no progress the pass made none: the
// result is ErrNoProgress joined with the other errors in step order (ErrNoProgress alone when
// there are none), so the liveness gate still sees a term that never loads and the errors are
// still logged (#737). Otherwise the first error is returned, or nil.
func Sequence(fs ...WorkFunc) WorkFunc {
	return func(ctx context.Context, w *Writer) error {
		var errs []error
		noProgress := false
		for _, f := range fs {
			err := f(ctx, w)
			switch {
			case err == nil:
			case errors.Is(err, core.ErrFenced), errors.Is(err, ErrNotLeader):
				return err
			case errors.Is(err, ErrNoProgress):
				noProgress = true
				if other := otherErrors(err); other != nil {
					errs = append(errs, other)
				}
			default:
				errs = append(errs, err)
			}
		}
		switch {
		case noProgress && len(errs) == 0:
			return ErrNoProgress
		case noProgress:
			return errors.Join(append([]error{ErrNoProgress}, errs...)...)
		case len(errs) > 0:
			return errs[0]
		}
		return nil
	}
}

// otherErrors is err without ErrNoProgress: the other errors a Sequence joined with it; nil when
// nothing is left.
func otherErrors(err error) error {
	if err == nil {
		return nil
	}
	if j, ok := err.(interface{ Unwrap() []error }); ok {
		var rest []error
		for _, e := range j.Unwrap() {
			if e = otherErrors(e); e != nil {
				rest = append(rest, e)
			}
		}
		if len(rest) == 0 {
			return nil
		}
		return errors.Join(rest...)
	}
	if errors.Is(err, ErrNoProgress) {
		return nil
	}
	return err
}
