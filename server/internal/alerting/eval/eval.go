// Package eval is the alert evaluator loop (#569, T16 §4.2–§4.3, ADR-0073 §3–§7): the alerting
// leader's work pass. Every candidate keeps a warm cache of compiled rules (Run); while leading,
// each pass (Work, and Step between the leader's other steps) schedules due ticks on the
// Postgres-time grid into a queue of up to 32 ticks per worker, which a bounded worker pool drains
// between passes, querying the QuerySource and stepping alertcore, and commits finished rule ticks
// per organisation in fenced transactions. Memory advances only after a commit; a failed commit
// reloads the rule from Postgres, so an ambiguous commit is never evaluated twice. Each committed
// chunk of ordinary rule ticks, and each confirmed idle, marks the leader's progress (ADR-0084).
package eval

import (
	"cmp"
	"context"
	"log/slog"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

const (
	defaultWorkers      = 64
	defaultQueryTimeout = 30 * time.Second
	defaultRefresh      = 60 * time.Second
	// maxQueryTimeout caps every query deadline (with the interval and QueryTimeout).
	maxQueryTimeout = 30 * time.Second
	// abandonGrace: a worker waits this long past the query deadline before it abandons the call.
	abandonGrace = 100 * time.Millisecond
	// wedgeFactor: more than wedgeFactor × Workers abandoned calls wedge the process.
	wedgeFactor = 4
	// loadTimeout bounds one load or reload attempt; loadBackoff doubles to loadBackoffMax.
	loadTimeout    = 10 * time.Second
	loadBackoff    = time.Second
	loadBackoffMax = 8 * time.Second
	// reloaders is the number of background reloaders per term.
	reloaders = 4
	// retryAfterCommit: a rule whose commit failed is not dispatched again before this.
	retryAfterCommit = time.Second
	// abdicateBudget bounds OnWedged (the release handover).
	abdicateBudget = 2 * time.Second
	// queuePerWorker bounds the ticks out per term (dispatched, their results not yet drained) to
	// queuePerWorker × Workers (#737, T16 §7): 2,048 at 64 workers.
	queuePerWorker = 32
)

// Options configure an Evaluator.
type Options struct {
	DB           *store.Db
	Source       QuerySource
	Clock        func() time.Time // Postgres time (lease.PGClock.Now); default time.Now
	Workers      int              // default 64
	QueryTimeout time.Duration    // alerting.evaluator.query_timeout, default 30 s
	Refresh      time.Duration    // full cache refresh, default 60 s
	Logger       *slog.Logger
	// OnCommit is called after each committed rule tick (tests and #591's bench).
	OnCommit func(CommitInfo)
	// Metrics receives the tick metrics (NewMetrics, #580); nil records none.
	Metrics *Metrics
	// OnWedged is called once when abandoned query calls exceed 4 × Workers (serve:
	// Candidate.Abdicate).
	OnWedged func(ctx context.Context)
	// TestBeforeCall, tests only (nil in production), runs first in a tick's query goroutine,
	// before the term's call gate; TestBeforeSource runs after the gate let the call through,
	// just before Source.Eval. Both get the rule and the term's token.
	TestBeforeCall   func(rule uuid.UUID, token int64)
	TestBeforeSource func(rule uuid.UUID, token int64)
}

// CommitInfo describes one committed rule tick: Started and Committed on the Postgres clock, TxDur
// the duration of its fenced transaction.
type CommitInfo struct {
	Rule               uuid.UUID
	Tick               time.Time
	Started, Committed time.Time
	TxDur              time.Duration
}

// runEntry is a rule's job in flight in one term (runKey): from dispatch until its result has been
// taken by a pass (committed or discarded, or the term dropped) and its query call has returned.
type runEntry struct {
	pendingResult bool
	pendingQuery  bool
	calling       bool // the call passed the term's gate (it may be in Source.Eval)
	abandoned     bool
}

// runKey is a running guard's key (#737): the term's token and the rule. A call of an ended term
// that never returns keeps its own entry, never the successor's rule, out of dispatch.
type runKey struct {
	token int64
	rule  uuid.UUID
}

// Evaluator is the evaluator of one process: the cache (Run) and the leader's pass (Work).
type Evaluator struct {
	o   Options
	rd  reader
	log *slog.Logger

	snap     atomic.Pointer[snapshot]
	compiles atomic.Int64

	// The cache's state, owned by refresh (one at a time).
	cacheMu    sync.Mutex
	compiled   map[verKey]*compiled
	bad        map[verKey]string
	skipLogged map[verKey]bool

	// The running guard (per term token) and the abandoned calls (process-wide, over every term).
	runMu         sync.Mutex
	running       map[runKey]*runEntry
	abandonLogged map[uuid.UUID]bool
	abandoned     atomic.Int64
	wedged        atomic.Bool
	abdicateOnce  sync.Once

	// The current term, owned by Work (one pass at a time).
	t *term
	// progress is the last published Progress of the current term (#694); nil: none.
	progress atomic.Pointer[Progress]
}

// New returns an evaluator over o.DB.
func New(o Options) *Evaluator {
	if o.Workers <= 0 {
		o.Workers = defaultWorkers
	}
	if o.QueryTimeout <= 0 {
		o.QueryTimeout = defaultQueryTimeout
	}
	if o.Refresh <= 0 {
		o.Refresh = defaultRefresh
	}
	if o.Clock == nil {
		o.Clock = time.Now
	}
	logger := o.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	e := &Evaluator{o: o, log: logger, compiled: map[verKey]*compiled{}, bad: map[verKey]string{}, skipLogged: map[verKey]bool{},
		running: map[runKey]*runEntry{}, abandonLogged: map[uuid.UUID]bool{}}
	if o.DB != nil {
		e.rd = dbReader{o.DB}
	}
	return e
}

// Work is the leader's work pass (leader.WorkFunc).
func (e *Evaluator) Work(ctx context.Context, w *leader.Writer) error {
	return e.pass(ctx, leaderWriter{w})
}

// Step is a pass without publish (ADR-0084, #694): the leader runs it between its other steps,
// so the evaluator commits, dispatches and marks progress while they run. It does nothing before
// the term's rules are loaded (Work loads them); only Work publishes Progress.
func (e *Evaluator) Step(ctx context.Context, w *leader.Writer) error {
	return e.step(ctx, leaderWriter{w})
}

// Wedged reports whether abandoned query calls exceeded the process-wide bound; it never clears.
func (e *Evaluator) Wedged() bool { return e.wedged.Load() }

// job is one rule tick dispatched to a worker, bound to its term's token. insts is the rule's map
// at dispatch, read-only.
type job struct {
	token  int64
	rule   *Rule
	gen    uint64
	tick   time.Time
	missed *core.MissedRange
	insts  map[instKey]*instance
}

// ruleState is a rule's state in a term.
type ruleState struct {
	org         core.OrgID
	gen         uint64
	lastDone    time.Time
	insts       map[instKey]*instance
	dirty       bool      // must be reloaded from Postgres before it is dispatched
	queued      bool      // a reload is in flight
	reloadAt    time.Time // not queued before (backoff)
	reloadFails int
	retryAt     time.Time // not dispatched before
	held        bool      // held back by the running guard in the current gap
	heartbeat   bool      // the organisation's heartbeat rule (#645)
	// commitFailed: the rule's last commit failed (cleared by its next commit); no idle is
	// confirmed meanwhile (ADR-0084).
	commitFailed bool
}

type reloadReq struct {
	org  core.OrgID
	ids  []uuid.UUID
	gens map[uuid.UUID]uint64
}

type reloadRes struct {
	req   reloadReq
	floor *time.Time // the organisation's persisted frontier (#694)
	marks map[uuid.UUID]time.Time
	insts map[uuid.UUID]map[instKey]*instance
	err   error
}

// term is the state of one leadership term (one fence). Nothing carries over between terms.
type term struct {
	fence  core.Fence
	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup // workers

	jobs chan *job
	done chan *result
	busy int // dispatched, not yet drained

	loadCh chan loaded
	ready  bool

	rules map[uuid.UUID]*ruleState
	gens  map[uuid.UUID]uint64
	queue []*result

	reloadQ    chan reloadReq
	reloadDone chan reloadRes

	commitFailing bool

	// calls is the term's call gate (#737): closed by dropTerm, after which no query of the term
	// calls the source.
	calls gate
	// call are this Work or Step's events that refuse a confirmed idle (ADR-0084).
	call callFlags

	// replayHours are the hours this term recorded per organisation (#666 §4.1): each is written
	// once a term.
	replayHours map[core.OrgID]map[time.Time]bool

	// The frontier (#694 §3.3): the tick of each rule's job in flight (dispatched, its result not
	// yet taken), the organisations whose transition events this pass committed, and each
	// organisation's floor: the highest frontier published in the term or persisted by the
	// grouper. No tick is dispatched below its organisation's floor.
	inflight map[uuid.UUID]time.Time
	wrote    map[core.OrgID]bool
	floor    map[core.OrgID]time.Time
}

// gate is a term's call gate.
type gate struct {
	mu     sync.Mutex
	closed bool
}

// callFlags are one Work or Step's events: an ordinary commit failed, a queued tick was superseded.
type callFlags struct {
	commitFailed, superseded bool
}

// loaded is a term's initial state: the rules and each organisation's persisted frontier.
type loaded struct {
	rules  map[uuid.UUID]*ruleState
	floors map[core.OrgID]time.Time
}

// pass is one work pass (plan #569 §4.3). It never waits for a query, a load or a reload.
func (e *Evaluator) pass(ctx context.Context, w writer) error {
	if e.wedged.Load() {
		e.abdicate(ctx)
		return leader.ErrNotLeader
	}
	t := e.t
	if f := w.Fence(); t == nil || t.fence != f {
		if t != nil {
			e.stopTerm(t)
		}
		e.t = e.newTerm(ctx, f)
		return leader.ErrNoProgress
	}
	if !t.ready {
		select {
		case l := <-t.loadCh:
			t.rules, t.ready = l.rules, true
			for id, rs := range l.rules {
				t.gens[id] = rs.gen
			}
			for org, f := range l.floors {
				t.raiseFloor(org, f)
			}
		default:
			return leader.ErrNoProgress
		}
	}
	snap, now, err := e.run(ctx, t, w)
	if err != nil {
		return err
	}
	e.publish(t, snap, now)
	return e.wedgedEnd(ctx)
}

// step is Step's pass: run without publish, on the current term once loaded (else nothing).
func (e *Evaluator) step(ctx context.Context, w writer) error {
	if e.wedged.Load() {
		e.abdicate(ctx)
		return leader.ErrNotLeader
	}
	t := e.t
	if t == nil || t.fence != w.Fence() || !t.ready {
		return nil
	}
	if _, _, err := e.run(ctx, t, w); err != nil {
		return err
	}
	return e.wedgedEnd(ctx)
}

// run is a loaded term's pass but the publish: drain, snapshot, commit, reloads, dispatch, then a
// progress mark when the evaluator is confirmed idle (ADR-0084). It returns the snapshot and the
// time it dispatched at.
func (e *Evaluator) run(ctx context.Context, t *term, w writer) (*snapshot, time.Time, error) {
	start := time.Now()
	t.call = callFlags{}
	e.drain(t)
	// The snapshot first: a rule that left it loses its term state before anything commits, so
	// a result that finished while it was being removed is discarded, never written.
	snap := e.snap.Load()
	e.syncSnapshot(t, snap)
	if err := e.commit(ctx, t, w, start); err != nil {
		return nil, time.Time{}, err
	}
	now := e.o.Clock()
	e.reloads(t, now)
	e.dispatch(t, snap, now)
	if e.idle(t, snap, now) {
		w.MarkProgress()
	}
	return snap, now, nil
}

// wedgedEnd ends the pass of a wedged evaluator (it abdicates).
func (e *Evaluator) wedgedEnd(ctx context.Context) error {
	if e.wedged.Load() {
		e.abdicate(ctx)
		return leader.ErrNotLeader
	}
	return nil
}

// idle reports a confirmed idle (ADR-0084): this Work or Step committed no failure and superseded
// nothing, and every ordinary rule (the heartbeat rules are ignored) is loaded, not reloading, not
// held back by retryAt, with its last commit not failed, and its due tick, if any, queued or held
// by this term's guard with no undone tick one interval old or older. A rule over the queue bound
// therefore fails it, and so does a call that never returns once its rule falls an interval
// behind (the wedge rule and the watchdog own that call, T16-011).
func (e *Evaluator) idle(t *term, snap *snapshot, now time.Time) bool {
	if snap == nil || t.call.commitFailed || t.call.superseded {
		return false
	}
	for _, r := range snap.list {
		if r.Heartbeat {
			continue
		}
		rs := t.rules[r.ID]
		if rs == nil || rs.dirty || rs.queued || now.Before(rs.retryAt) || rs.commitFailed {
			return false
		}
		tick, missed := e.dueOf(t, r, rs, now)
		if tick.IsZero() {
			continue
		}
		oldest := tick
		if missed != nil {
			oldest = missed.First
		}
		if !now.Before(oldest.Add(r.Interval)) {
			return false
		}
		if _, out := t.inflight[r.ID]; out {
			continue
		}
		if !e.isRunning(t.fence.Token, r.ID) {
			return false
		}
	}
	return true
}

// newTerm starts a term's workers, reloaders and loader, on a context that ends with the term's.
func (e *Evaluator) newTerm(ctx context.Context, f core.Fence) *term {
	tctx, cancel := context.WithCancel(ctx)
	e.progress.Store(nil)
	bound := queuePerWorker * e.o.Workers
	t := &term{fence: f, ctx: tctx, cancel: cancel, jobs: make(chan *job, bound), done: make(chan *result, bound),
		loadCh: make(chan loaded, 1), gens: map[uuid.UUID]uint64{}, rules: map[uuid.UUID]*ruleState{},
		reloadQ: make(chan reloadReq, 256), reloadDone: make(chan reloadRes, 256),
		inflight: map[uuid.UUID]time.Time{}, wrote: map[core.OrgID]bool{}, floor: map[core.OrgID]time.Time{}}
	for range e.o.Workers {
		t.wg.Add(1)
		go e.worker(t)
	}
	for range reloaders {
		go e.reloader(t)
	}
	go e.load(t)
	return t
}

// stopTerm ends a term: dropTerm cancels it and releases its guard, and once its workers have
// left, every job and result it still holds is discarded without a write.
func (e *Evaluator) stopTerm(t *term) {
	e.dropTerm(t)
	e.o.Metrics.heartbeatAge(0)
	t.queue = nil
	go func() {
		t.wg.Wait()
		for {
			select {
			case <-t.done:
			case <-t.jobs:
			default:
				return
			}
		}
	}()
}

// dropTerm drops a term (#737 §4.2): it cancels the term's context (every query context derives
// from it, so a call that enters the source later gets a cancelled context), closes the term's
// call gate (no query of the term calls the source after it), and clears the term's guard
// entries: those without a query in flight go, the others only count abandonment until their call
// returns. Their token is the term's, so none of them keeps a rule from the successor.
func (e *Evaluator) dropTerm(t *term) {
	t.cancel()
	t.calls.mu.Lock()
	t.calls.closed = true
	t.calls.mu.Unlock()
	e.runMu.Lock()
	defer e.runMu.Unlock()
	for k, ent := range e.running {
		if k.token != t.fence.Token {
			continue
		}
		ent.pendingResult = false
		if !ent.pendingQuery {
			delete(e.running, k)
		}
	}
}

// load reads the term's initial state: rules_for_eval (each rule's last tick), then each
// organisation's instances, under a 10 s deadline per attempt, retried after 1, 2, 4 and 8 s.
func (e *Evaluator) load(t *term) {
	backoff := loadBackoff
	for {
		l, err := e.loadOnce(t.ctx)
		if err == nil {
			t.loadCh <- l
			return
		}
		if t.ctx.Err() != nil {
			return
		}
		e.log.Warn("alerting_load_failed", "token", t.fence.Token, "retry_in", backoff.String(), "error", err.Error())
		if !sleepCtx(t.ctx, backoff) {
			return
		}
		backoff = min(2*backoff, loadBackoffMax)
	}
}

func (e *Evaluator) loadOnce(ctx context.Context) (loaded, error) {
	ctx, cancel := context.WithTimeout(ctx, loadTimeout)
	defer cancel()
	refs, err := e.rd.RulesForEval(ctx)
	if err != nil {
		return loaded{}, err
	}
	floors := map[core.OrgID]time.Time{}
	rules := make(map[uuid.UUID]*ruleState, len(refs))
	var orgs []core.OrgID
	for _, r := range refs {
		if !slices.Contains(orgs, r.Org) {
			orgs = append(orgs, r.Org)
		}
		rules[r.ID] = &ruleState{org: r.Org, gen: 1, lastDone: utc(r.LastEval), insts: map[instKey]*instance{}}
	}
	for _, org := range orgs {
		err := e.rd.ReadOrg(ctx, org, func(ctx context.Context, or orgReader) error {
			f, err := or.GrouperFrontier(ctx)
			if err != nil {
				return err
			}
			if f != nil {
				floors[org] = f.UTC()
			}
			return or.Instances(ctx, nil, func(row core.InstanceRow) error {
				rs, ok := rules[row.Rule]
				if !ok {
					return nil // a deleted rule's rows (kept, not evaluated)
				}
				k, in, err := restore(row, rs.lastDone)
				if err != nil {
					e.log.Error("alerting_instance_unreadable", "rule", row.Rule.String(), "error", err.Error())
					return nil
				}
				rs.insts[k] = in
				return nil
			})
		})
		if err != nil {
			return loaded{}, err
		}
	}
	if err := ctx.Err(); err != nil {
		return loaded{}, err
	}
	return loaded{rules: rules, floors: floors}, nil
}

// utc is t in UTC; the zero time stays zero.
func utc(t time.Time) time.Time {
	if t.IsZero() {
		return time.Time{}
	}
	return t.UTC()
}

// reloader serves the term's dirty-rule reloads: per organisation one transaction reading the
// rules' marks and instances under a 10 s deadline.
func (e *Evaluator) reloader(t *term) {
	for {
		select {
		case <-t.ctx.Done():
			return
		case req := <-t.reloadQ:
			res := e.reload(t.ctx, req)
			select {
			case t.reloadDone <- res:
			case <-t.ctx.Done():
				return
			}
		}
	}
}

func (e *Evaluator) reload(ctx context.Context, req reloadReq) reloadRes {
	ctx, cancel := context.WithTimeout(ctx, loadTimeout)
	defer cancel()
	res := reloadRes{req: req, insts: make(map[uuid.UUID]map[instKey]*instance, len(req.ids))}
	res.err = e.rd.ReadOrg(ctx, req.org, func(ctx context.Context, or orgReader) error {
		f, err := or.GrouperFrontier(ctx)
		if err != nil {
			return err
		}
		res.floor = f
		marks, err := or.RuleEvalMarks(ctx, req.ids)
		if err != nil {
			return err
		}
		res.marks = marks
		for _, id := range req.ids {
			res.insts[id] = map[instKey]*instance{}
		}
		return or.Instances(ctx, req.ids, func(row core.InstanceRow) error {
			m, ok := res.insts[row.Rule]
			if !ok {
				return nil
			}
			k, in, err := restore(row, utc(marks[row.Rule]))
			if err != nil {
				e.log.Error("alerting_instance_unreadable", "rule", row.Rule.String(), "error", err.Error())
				return nil
			}
			m[k] = in
			return nil
		})
	})
	return res
}

// worker runs jobs until the term ends. A job taken after the end yields no result (dropTerm
// owns its guard entry).
func (e *Evaluator) worker(t *term) {
	defer t.wg.Done()
	for {
		select {
		case <-t.ctx.Done():
			return
		case j := <-t.jobs:
			if t.ctx.Err() != nil || j.token != t.fence.Token {
				return
			}
			t.done <- e.runJob(t, j) // never blocks: at most queuePerWorker × Workers jobs are out
		}
	}
}

// runJob runs one rule tick (plan #569 §4.4 step 1): the query in its own goroutine under its
// deadline, then the tick. At the deadline (plus 100 ms) the worker leaves with ErrQueryDeadline;
// the call, if it has not returned, is abandoned and keeps only its rule out of dispatch. A tick a
// newer one replaced while it was queued (now ≥ tick + interval) is superseded: dropped without a
// query, before and after the pause read (#737, T16-037).
func (e *Evaluator) runJob(t *term, j *job) *result {
	started := e.o.Clock()
	if j.rule.Heartbeat {
		// No pause read and no query (#645 §4.1): the commit writes the heartbeat event.
		return &result{j: j, started: started, hb: true}
	}
	if !started.Before(j.tick.Add(j.rule.Interval)) {
		return &result{j: j, started: started, superseded: true}
	}
	paused, epoch, ok := e.tickState(t.ctx, j.rule)
	if t.ctx.Err() != nil {
		return &result{j: j, started: started, cancelled: true}
	}
	if !e.o.Clock().Before(j.tick.Add(j.rule.Interval)) {
		return &result{j: j, started: started, superseded: true}
	}
	if !ok {
		return &result{j: j, started: started, skip: true}
	}
	res := e.runTick(t, j, paused, started)
	if t.ctx.Err() != nil {
		res.cancelled = true
	}
	// Every mark carries the epoch the tick read (#682): a restore committed since moves the
	// rule's epoch, and the commit then writes nothing of this tick.
	for i := range res.b.Marks {
		res.b.Marks[i].Epoch = epoch
	}
	return res
}

// runTick queries the source (unless paused) and builds the tick's result. The query goroutine
// calls the source only through the term's call gate, with a context derived from the term's.
func (e *Evaluator) runTick(t *term, j *job, paused bool, started time.Time) *result {
	var ans Answer
	var qerr error
	if !paused {
		timeout := min(j.rule.Interval, maxQueryTimeout, e.o.QueryTimeout)
		qctx, cancel := context.WithTimeout(t.ctx, timeout)
		type answer struct {
			a   Answer
			err error
		}
		ch := make(chan answer, 1)
		e.queryStarted(j.token, j.rule.ID)
		go func() {
			defer cancel()
			if !e.beginCall(t, j) {
				// The term was dropped: no source call.
				e.queryReturned(j.token, j.rule.ID)
				ch <- answer{err: context.Canceled}
				return
			}
			if h := e.o.TestBeforeSource; h != nil {
				h(j.rule.ID, j.token)
			}
			a, err := e.o.Source.Eval(qctx, j.rule, j.tick)
			// Returned before the answer is handed over, so a committed result never finds its
			// call still counted as running.
			e.queryReturned(j.token, j.rule.ID)
			ch <- answer{a, err}
		}()
		timer := time.NewTimer(timeout + abandonGrace)
		select {
		case r := <-ch:
			ans, qerr = r.a, r.err
		case <-timer.C:
			qerr = ErrQueryDeadline
			e.markAbandoned(j)
		}
		timer.Stop()
		cancel()
	}
	dur := e.o.Clock().Sub(started)
	res, err := e.evalTick(j, ans, qerr, paused, started, dur)
	if err == nil {
		return res
	}
	// A tick that cannot be built is a rule-level error, never a crash of the loop.
	e.log.Error("alerting_tick_failed", "rule", j.rule.ID.String(), "error", err.Error())
	if res, err = e.evalTick(j, Answer{}, err, false, started, dur); err == nil {
		return res
	}
	return &result{j: j, started: started, next: j.insts,
		b: core.EvalBatch{Marks: []core.EvalMark{{Rule: j.rule.ID, At: j.tick, Status: statusError}}}}
}

// pauseReadLimit bounds a tick's read of its rule's pause flag.
const pauseReadLimit = 2 * time.Second

// tickState is the rule's pause flag and evaluation epoch as the tick starts, read in the tick's
// own short transaction (#616, #682): the cached rule's flag can be up to a debounced refresh
// old, so a pause or resume committed before the tick would otherwise be missed, and the epoch
// fences the tick against a restore committed before its result. ok is false when the read
// failed: the tick is then skipped (no query, nothing written) and runs again on the next pass, so
// neither a stale cached flag nor a transient failure evaluates a paused rule. Without a reader
// (the unit fakes) the cached flag is used and the epoch is -1 (not checked).
func (e *Evaluator) tickState(ctx context.Context, r *Rule) (paused bool, epoch int64, ok bool) {
	if e.rd == nil {
		return r.Paused, -1, true
	}
	rctx, cancel := context.WithTimeout(ctx, pauseReadLimit)
	defer cancel()
	err := e.rd.ReadOrg(rctx, r.Org, func(ctx context.Context, or orgReader) error {
		var err error
		paused, epoch, err = or.RuleTickState(ctx, r.ID)
		return err
	})
	if err != nil {
		if ctx.Err() == nil {
			e.log.Warn("alerting_pause_read_failed", "rule", r.ID.String(), "error", err.Error())
		}
		return false, 0, false
	}
	return paused, epoch, true
}

// beginCall is a query goroutine's first action: after TestBeforeCall (tests only), it passes the
// term's call gate (false: the term was dropped, no source call) and marks the guard entry calling.
func (e *Evaluator) beginCall(t *term, j *job) bool {
	if h := e.o.TestBeforeCall; h != nil {
		h(j.rule.ID, j.token)
	}
	t.calls.mu.Lock()
	defer t.calls.mu.Unlock()
	if t.calls.closed {
		return false
	}
	e.runMu.Lock()
	if ent := e.running[runKey{j.token, j.rule.ID}]; ent != nil {
		ent.calling = true
	}
	e.runMu.Unlock()
	return true
}

// The running guard: per term token and rule (#737); the abandoned count is process-wide.

func (e *Evaluator) isRunning(token int64, id uuid.UUID) bool {
	e.runMu.Lock()
	defer e.runMu.Unlock()
	_, ok := e.running[runKey{token, id}]
	return ok
}

func (e *Evaluator) setRunning(token int64, id uuid.UUID) {
	e.runMu.Lock()
	e.running[runKey{token, id}] = &runEntry{pendingResult: true}
	e.runMu.Unlock()
}

func (e *Evaluator) queryStarted(token int64, id uuid.UUID) {
	e.runMu.Lock()
	if ent := e.running[runKey{token, id}]; ent != nil {
		ent.pendingQuery = true
	}
	e.runMu.Unlock()
}

func (e *Evaluator) queryReturned(token int64, id uuid.UUID) {
	e.runMu.Lock()
	defer e.runMu.Unlock()
	k := runKey{token, id}
	ent := e.running[k]
	if ent == nil {
		return
	}
	ent.pendingQuery, ent.calling = false, false
	if ent.abandoned {
		ent.abandoned = false
		e.abandoned.Add(-1)
	}
	if !ent.pendingResult {
		delete(e.running, k)
	}
}

// resultTaken records that a pass took the rule's result (committed or discarded).
func (e *Evaluator) resultTaken(token int64, id uuid.UUID) {
	e.runMu.Lock()
	defer e.runMu.Unlock()
	k := runKey{token, id}
	ent := e.running[k]
	if ent == nil {
		return
	}
	ent.pendingResult = false
	if !ent.pendingQuery {
		delete(e.running, k)
	}
}

// markAbandoned counts a call past its deadline that has not returned; above 4 × Workers the
// evaluator is wedged for good (plan #569 §4.4 step 1). A query goroutine that never passed the
// call gate is not a source call and is not counted.
func (e *Evaluator) markAbandoned(j *job) {
	e.runMu.Lock()
	ent := e.running[runKey{j.token, j.rule.ID}]
	if ent == nil || !ent.pendingQuery || !ent.calling || ent.abandoned {
		e.runMu.Unlock()
		return
	}
	ent.abandoned = true
	n := e.abandoned.Add(1)
	first := !e.abandonLogged[j.rule.ID]
	e.abandonLogged[j.rule.ID] = true
	e.runMu.Unlock()
	if first {
		e.log.Warn("alerting_query_abandoned", "rule", j.rule.ID.String(), "tick", j.tick.UnixMilli())
	}
	if n > int64(wedgeFactor*e.o.Workers) && e.wedged.CompareAndSwap(false, true) {
		e.log.Error("alerting_query_source_wedged", "abandoned", n, "workers", e.o.Workers)
		go e.abdicate(context.Background())
	}
}

// abdicate calls OnWedged once, under its own deadline.
func (e *Evaluator) abdicate(ctx context.Context) {
	e.abdicateOnce.Do(func() {
		if e.o.OnWedged == nil {
			return
		}
		actx, cancel := context.WithTimeout(context.WithoutCancel(ctx), abdicateBudget)
		defer cancel()
		e.o.OnWedged(actx)
	})
}

// drain moves the finished results into the commit queue (step 2).
func (e *Evaluator) drain(t *term) {
	for {
		select {
		case r := <-t.done:
			t.busy--
			t.queue = append(t.queue, r)
		default:
			return
		}
	}
}

// syncSnapshot keeps the term's rules in step with the snapshot (step 6): a rule gone loses its
// term state (its rows stay); a rule in the snapshot without term state (new, or back) gets a new
// generation and is dirty, so it is reloaded before it is dispatched.
func (e *Evaluator) syncSnapshot(t *term, snap *snapshot) {
	if snap == nil {
		return
	}
	for id := range t.rules {
		if _, ok := snap.rules[id]; !ok {
			delete(t.rules, id)
		}
	}
	for _, r := range snap.list {
		if _, ok := t.rules[r.ID]; ok {
			continue
		}
		g := t.gens[r.ID] + 1
		t.gens[r.ID] = g
		// A heartbeat rule has nothing to reload (#645 §4.1): not dirty, lastDone zero, so a new
		// term (or a new heartbeat organisation) ticks at once.
		t.rules[r.ID] = &ruleState{org: r.Org, gen: g, dirty: !r.Heartbeat, heartbeat: r.Heartbeat}
	}
}

// reloads takes the finished reloads and hands the dirty rules not yet queued to the reloaders
// (step 4). A failed reload leaves its rules dirty, queued again after 1, 2, 4, 8 s.
func (e *Evaluator) reloads(t *term, now time.Time) {
	for done := false; !done; {
		select {
		case rr := <-t.reloadDone:
			e.applyReload(t, rr, now)
		default:
			done = true
		}
	}
	byOrg := map[core.OrgID]*reloadReq{}
	var orgs []core.OrgID
	for id, rs := range t.rules {
		if !rs.dirty || rs.queued || now.Before(rs.reloadAt) {
			continue
		}
		req := byOrg[rs.org]
		if req == nil {
			req = &reloadReq{org: rs.org, gens: map[uuid.UUID]uint64{}}
			byOrg[rs.org] = req
			orgs = append(orgs, rs.org)
		}
		req.ids = append(req.ids, id)
		req.gens[id] = rs.gen
	}
	for _, org := range orgs {
		req := byOrg[org]
		select {
		case t.reloadQ <- *req:
			for _, id := range req.ids {
				t.rules[id].queued = true
			}
		default:
			return // the reloaders are busy: a later pass queues the rest
		}
	}
}

func (e *Evaluator) applyReload(t *term, rr reloadRes, now time.Time) {
	if rr.err != nil && t.ctx.Err() == nil {
		e.log.Warn("alerting_reload_failed", "org", rr.req.org.String(), "rules", len(rr.req.ids), "error", rr.err.Error())
	}
	if rr.err == nil && rr.floor != nil {
		t.raiseFloor(rr.req.org, *rr.floor)
	}
	for _, id := range rr.req.ids {
		rs := t.rules[id]
		if rs == nil || rs.gen != rr.req.gens[id] || !rs.queued {
			continue // left the snapshot meanwhile: a return reloads again
		}
		rs.queued = false
		if rr.err != nil {
			rs.reloadFails++
			rs.reloadAt = now.Add(min(loadBackoff<<min(rs.reloadFails-1, 3), loadBackoffMax))
			continue
		}
		rs.dirty, rs.reloadFails = false, 0
		rs.lastDone, rs.insts = utc(rr.marks[id]), rr.insts[id]
	}
}

// dispatch queues the due ticks for the workers in tick order (step 5), up to queuePerWorker ×
// Workers out per term (#737): the workers run them between passes, and the ones over the bound
// wait for a later pass. A rule whose previous job of this term is still out is not dispatched;
// its ticks become missed with reason queryRunning. A heartbeat tick runs no query (#645 §4.1):
// its result is queued for the next commit at once, never behind a query.
func (e *Evaluator) dispatch(t *term, snap *snapshot, now time.Time) {
	if snap == nil {
		return
	}
	tok := t.fence.Token
	var due []*job
	for _, r := range snap.list {
		rs := t.rules[r.ID]
		if rs == nil || rs.dirty || now.Before(rs.retryAt) {
			continue
		}
		tick, missed := e.dueOf(t, r, rs, now)
		if tick.IsZero() {
			continue
		}
		if e.isRunning(tok, r.ID) {
			rs.held = true
			continue
		}
		if missed != nil {
			missed.Reason = core.MissedNotRun
			if rs.held {
				missed.Reason = core.MissedQueryRunning
			}
		}
		due = append(due, &job{token: tok, rule: r, gen: rs.gen, tick: tick, missed: missed, insts: rs.insts})
	}
	slices.SortStableFunc(due, func(a, b *job) int { return cmp.Compare(a.tick.UnixMilli(), b.tick.UnixMilli()) })
	bound := queuePerWorker * e.o.Workers
	for _, j := range due {
		if j.rule.Heartbeat {
			e.setRunning(tok, j.rule.ID)
			t.inflight[j.rule.ID] = j.tick
			t.queue = append(t.queue, &result{j: j, started: now, hb: true})
			continue
		}
		if t.busy >= bound {
			continue
		}
		e.setRunning(tok, j.rule.ID)
		t.inflight[j.rule.ID] = j.tick
		t.busy++
		t.jobs <- j
	}
}

// dueOf is the rule's due tick at now: dueTick, no tick below the organisation's floor (#694; the
// heartbeat rule, which writes no transition, is not clamped).
func (e *Evaluator) dueOf(t *term, r *Rule, rs *ruleState, now time.Time) (time.Time, *core.MissedRange) {
	if r.Heartbeat {
		return dueTick(now, r.Offset, r.Interval, rs.lastDone)
	}
	return dueTickFloor(now, r.Offset, r.Interval, rs.lastDone, t.floor[r.Org])
}

// taken records that the pass took the rule's result (committed or discarded): its job is no
// longer in flight.
func (e *Evaluator) taken(t *term, id uuid.UUID) {
	delete(t.inflight, id)
	e.resultTaken(t.fence.Token, id)
}

// raiseFloor raises the organisation's floor to f.
func (t *term) raiseFloor(org core.OrgID, f time.Time) {
	if f.After(t.floor[org]) {
		t.floor[org] = f.UTC()
	}
}

// publish publishes the pass's Progress at now (#694 §3.3): per organisation with rules in the
// snapshot, the frontier is the earliest of now and, over its rules but the heartbeat, the tick of
// a job in flight, the newest grid tick of a rule not yet in the term, and the due tick; floored to
// the microsecond. Every transition event timed before it is committed: a rule's ticks before its
// job in flight or its due tick are, and a rule not due ticks next after now. Rules the snapshot
// does not have yet tick at or above the floor, which the published frontier raises.
func (e *Evaluator) publish(t *term, snap *snapshot, now time.Time) {
	if snap == nil {
		return
	}
	at := now.UTC().Truncate(time.Microsecond)
	orgs := map[core.OrgID]OrgProgress{}
	for _, r := range snap.list {
		if r.Heartbeat {
			continue
		}
		op, ok := orgs[r.Org]
		if !ok {
			op.Frontier = at
		}
		var b time.Time
		if rs := t.rules[r.ID]; rs == nil {
			b = lease.TickAt(at.Add(-r.Offset), r.Interval).Add(r.Offset).UTC()
		} else {
			b = t.inflight[r.ID]
			if due, _ := e.dueOf(t, r, rs, at); !due.IsZero() && (b.IsZero() || due.Before(b)) {
				b = due
			}
		}
		if !b.IsZero() && b.Before(op.Frontier) {
			op.Frontier = b
		}
		orgs[r.Org] = op
	}
	for org, op := range orgs {
		op.Frontier = op.Frontier.Truncate(time.Microsecond)
		op.Wrote = t.wrote[org]
		orgs[org] = op
		t.raiseFloor(org, op.Frontier)
	}
	clear(t.wrote)
	e.progress.Store(&Progress{Token: t.fence.Token, At: at, Orgs: orgs})
}

// OrgProgress is one organisation's published progress (#694 §3.3): every transition event timed
// strictly before Frontier is committed; Wrote is true when the pass committed transition events
// of the organisation.
type OrgProgress struct {
	Frontier time.Time
	Wrote    bool
}

// Progress is the evaluator's progress, published at the end of each pass of a term (Token).
type Progress struct {
	Token int64
	At    time.Time
	Orgs  map[core.OrgID]OrgProgress
}

// Progress is the last published progress; false until the term's rules are loaded. Safe from
// any goroutine: a published Progress is never changed.
func (e *Evaluator) Progress() (Progress, bool) {
	p := e.progress.Load()
	if p == nil {
		return Progress{}, false
	}
	return *p, true
}
