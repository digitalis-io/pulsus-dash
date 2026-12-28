package rca

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/telemetry"
)

// The runner's defaults.
const (
	defaultWorkers = 4
	defaultQueue   = 4096
	defaultSweep   = 30 * time.Second
	defaultPage    = 200
)

// Writer is a fenced writer of one term (leader.Writer): its fence and its fenced transactions.
type Writer = incidents.Writer

// GraphFunc is an organisation's entity graph for one run (nil, or an error: the run is degraded).
type GraphFunc func(ctx context.Context, org core.OrgID) (incidents.Graph, error)

// Options are the runner's dependencies. Graph nil is no graph (every run degraded, as serve runs
// until the T12 graph, #720); Workers 0 is 4; Queue 0 is 4096 jobs; Sweep 0 is 30 s; Page 0 is
// 200 incidents; a nil Logger discards; a nil Registerer keeps the metrics unregistered.
type Options struct {
	DB         *store.Db
	Graph      GraphFunc
	Workers    int
	Queue      int
	Sweep      time.Duration
	Page       int
	Logger     *slog.Logger
	Registerer prometheus.Registerer
	// TestNow, tests only (nil in production), is the results' created_at (nil: the Postgres
	// clock).
	TestNow func() time.Time
	// TestHook, tests only (nil in production), is called at a run's stages: "analysed" (after the
	// snapshot, before the deadline check) and "before-commit" (the write done, COMMIT not issued).
	TestHook func(stage string)
	// TestSweepHook, tests only (nil in production), is called with the sweep's context and the
	// organisation inside each organisation's page transaction, before its read (a blocked or slow
	// sweep, a slow cleanup).
	TestSweepHook func(ctx context.Context, org core.OrgID)
	// JobLag is the process's dash_job_lag_seconds (telemetry.NewJobLag, registered by its
	// owner). nil: the runner builds one and registers it on Registerer with its other metrics.
	JobLag *prometheus.HistogramVec
	// TestLagClock, tests only (nil in production: time.Now), stamps a job's queue time and its
	// start.
	TestLagClock func() time.Time
}

// JobLagJob is the runner's job label of dash_job_lag_seconds (T06 §7).
const JobLagJob = "rca1"

// Outcome is how one run ended (dash_rca_stage1_runs_total{outcome}).
type Outcome string

// The outcomes (§4.2).
const (
	// Written: a result naming the top candidate was written with the run record.
	Written Outcome = "written"
	// Cleared: no candidate, and the incident had an origin or a result pending: a clear was written.
	Cleared Outcome = "cleared"
	// NoCandidate: no candidate and nothing to clear: the run record only.
	NoCandidate Outcome = "no_candidate"
	// Unchanged: the inputs hash, the applied origin and no result pending match the run record.
	Unchanged Outcome = "unchanged"
	// Stale: the inputs changed between the analysis and the write: nothing written, queued again.
	Stale Outcome = "stale"
	// NotOpen: the incident is absent, resolved or merged (or the organisation has no grouper).
	NotOpen Outcome = "not_open"
	// Timeout: the budget ran out, or the write would have started after WriteFrom.
	Timeout Outcome = "timeout"
	// Fenced: the term that queued the job ended.
	Fenced Outcome = "fenced"
	// Ambiguous: COMMIT was issued and failed: it may or may not have committed.
	Ambiguous Outcome = "ambiguous"
	// Error: any other failure.
	Error Outcome = "error"
)

var outcomes = []Outcome{Written, Cleared, NoCandidate, Unchanged, Stale, NotOpen, Timeout, Fenced, Ambiguous, Error}

// key is a job's key: one incident of one organisation.
type key struct {
	org core.OrgID
	id  uuid.UUID
}

// job is a queued run with the writer of the term that queued it.
type job struct {
	w      Writer
	k      key
	queued time.Time // when the job entered the queue (kept when its incident is queued again)
}

// Runner runs stage 1 on the alerting leader (§4.1): the grouper's OnCommit and the leader's sweep
// queue jobs (deduplicated by incident, bounded); the workers run them, one per incident at a
// time, each fenced by the term that queued it. EndTerm drops the queue and cancels the runs.
type Runner struct {
	o         Options
	log       *slog.Logger
	runs      *prometheus.CounterVec
	duration  prometheus.Histogram
	dropped   prometheus.Counter
	graphDown prometheus.Counter
	sweepCut  prometheus.Counter
	// lag is JobLag's rca1 series (T06 §4.8), created in New so it is exported at 0.
	lag  prometheus.Observer
	now  func() time.Time
	wake chan struct{}

	mu         sync.Mutex
	queue      []job
	inQueue    map[key]bool
	running    map[key]bool
	cursor     map[core.OrgID]int64
	fence      core.Fence
	termCtx    context.Context
	termCancel context.CancelFunc
	lastSweep  time.Time
	// sweepLeft is the organisations a sweep cut by its budget has not paged yet (the next pass
	// resumes with them).
	sweepLeft []core.OrgID
}

// New returns a runner with its metrics registered on o.Registerer.
func New(o Options) (*Runner, error) {
	if o.DB == nil {
		return nil, errors.New("rca: the runner needs a database")
	}
	if o.Workers <= 0 {
		o.Workers = defaultWorkers
	}
	if o.Queue <= 0 {
		o.Queue = defaultQueue
	}
	if o.Sweep <= 0 {
		o.Sweep = defaultSweep
	}
	if o.Page <= 0 {
		o.Page = defaultPage
	}
	r := &Runner{o: o, log: o.Logger, wake: make(chan struct{}, 1), inQueue: map[key]bool{}, running: map[key]bool{}, cursor: map[core.OrgID]int64{},
		runs: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_rca_stage1_runs_total",
			Help: "RCA stage-1 runs by outcome (#706, T15 §4.2)."}, []string{"outcome"}),
		duration: prometheus.NewHistogram(prometheus.HistogramOpts{Name: "dash_rca_stage1_duration_seconds",
			Help: "RCA stage-1 run durations (#706).", Buckets: prometheus.ExponentialBucketsRange(0.01, 8, 10)}),
		dropped: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_rca_stage1_dropped_total",
			Help: "RCA stage-1 jobs not queued because the queue was full (#706); the sweep queues them again."}),
		graphDown: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_rca_stage1_graph_unavailable_total",
			Help: "RCA stage-1 runs whose organisation graph failed: they ran degraded on the own entities (#706)."}),
		sweepCut: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_rca_stage1_sweep_cut_total",
			Help: "RCA stage-1 sweeps stopped by their 2 s budget; the next pass resumes them (#706)."}),
	}
	if r.log == nil {
		r.log = slog.New(slog.DiscardHandler)
	}
	r.now = o.TestLagClock
	if r.now == nil {
		r.now = time.Now
	}
	for _, out := range outcomes {
		r.runs.WithLabelValues(string(out))
	}
	collectors := []prometheus.Collector{r.runs, r.duration, r.dropped, r.graphDown, r.sweepCut}
	if o.JobLag == nil {
		// No shared vec (tests): the runner's own, registered with its other metrics.
		o.JobLag = telemetry.NewJobLag()
		collectors = append(collectors, o.JobLag)
	}
	r.o.JobLag = o.JobLag
	r.lag = o.JobLag.WithLabelValues(JobLagJob)
	if o.Registerer != nil {
		for _, c := range collectors {
			if err := o.Registerer.Register(c); err != nil {
				return nil, fmt.Errorf("rca metrics: %w", err)
			}
		}
	}
	return r, nil
}

// signal wakes a waiting worker (non-blocking).
func (r *Runner) signal() {
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

// termLocked makes w's term the runner's: a newer fence ends the current term (its queue, cursors
// and runs) and starts a new one; it reports false for a writer of an older term (its jobs are
// dropped). r.mu is held.
func (r *Runner) termLocked(w Writer) bool {
	f := w.Fence()
	if r.termCtx != nil && f == r.fence {
		return true
	}
	if r.termCtx != nil && f.JobKey == r.fence.JobKey && f.Token < r.fence.Token {
		return false
	}
	r.endTermLocked()
	r.fence = f
	r.termCtx, r.termCancel = context.WithCancel(store.WithSystem(context.Background()))
	return true
}

// endTermLocked drops the queue and the cursors and cancels the term's runs. r.mu is held.
func (r *Runner) endTermLocked() {
	if r.termCancel != nil {
		r.termCancel()
	}
	r.queue, r.inQueue, r.cursor = nil, map[key]bool{}, map[core.OrgID]int64{}
	r.fence, r.termCtx, r.termCancel, r.lastSweep, r.sweepLeft = core.Fence{}, nil, nil, time.Time{}, nil
}

// addLocked queues j unless its incident is queued already (true: queued or already there; the
// queued job keeps its stamp, so its lag counts from the first demand); a full queue refuses it
// (false). A queued job is stamped now (dash_job_lag_seconds). r.mu is held.
func (r *Runner) addLocked(j job) bool {
	if r.inQueue[j.k] {
		return true
	}
	if len(r.queue) >= r.o.Queue {
		return false
	}
	j.queued = r.now()
	r.queue = append(r.queue, j)
	r.inQueue[j.k] = true
	return true
}

// Enqueue queues a run of each incident of org with w (incidents.Options.OnCommit). It never
// blocks; a full queue drops the rest and counts them (the sweep queues them again).
func (r *Runner) Enqueue(w Writer, org core.OrgID, ids []uuid.UUID) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.termLocked(w) {
		return
	}
	for _, id := range ids {
		if !r.addLocked(job{w: w, k: key{org, id}}) {
			r.dropped.Inc()
		}
	}
	r.signal()
}

// EndTerm drops the queue and the cursors and cancels the runs in flight (leader.Deps.OnTermEnd).
func (r *Runner) EndTerm() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.endTermLocked()
}

// queued is the queue in order (tests).
func (r *Runner) queued() []key {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]key, 0, len(r.queue))
	for _, j := range r.queue {
		out = append(out, j.k)
	}
	return out
}

// take dequeues the first job whose incident is not running, marks it running, observes its lag
// (dash_job_lag_seconds{job="rca1"}: now minus its queue stamp; once per run) and returns it with
// its term's context; ok is false when there is none.
func (r *Runner) take() (job, context.Context, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, j := range r.queue {
		if r.running[j.k] {
			continue
		}
		r.queue = append(r.queue[:i:i], r.queue[i+1:]...)
		delete(r.inQueue, j.k)
		r.running[j.k] = true
		r.lag.Observe(r.now().Sub(j.queued).Seconds())
		if len(r.queue) > 0 {
			r.signal()
		}
		ctx := r.termCtx
		if ctx == nil {
			ctx = store.WithSystem(context.Background())
		}
		return j, ctx, true
	}
	return job{}, nil, false
}

// done marks k's run finished.
func (r *Runner) done(k key) {
	r.mu.Lock()
	delete(r.running, k)
	n := len(r.queue)
	r.mu.Unlock()
	if n > 0 {
		r.signal()
	}
}

// Run runs the workers until ctx ends (the process lifetime). Each run is bound to its term: it is
// cancelled when the term ends or ctx does.
func (r *Runner) Run(ctx context.Context) {
	var wg sync.WaitGroup
	for range r.o.Workers {
		wg.Go(func() {
			for {
				j, jctx, ok := r.take()
				if !ok {
					select {
					case <-ctx.Done():
						return
					case <-r.wake:
					}
					continue
				}
				rctx, cancel := context.WithCancel(jctx)
				stop := context.AfterFunc(ctx, cancel)
				_, _ = r.RunOne(rctx, j.w, j.k.org, j.k.id)
				stop()
				cancel()
				r.done(j.k)
			}
		})
	}
	wg.Wait()
}

// Drain runs the queued jobs inline, one at a time, until the queue is empty (tests: no workers);
// it returns only ctx's error.
func (r *Runner) Drain(ctx context.Context) error {
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		j, _, ok := r.take()
		if !ok {
			return nil
		}
		_, _ = r.RunOne(ctx, j.w, j.k.org, j.k.id)
		r.done(j.k)
	}
}

// Work is the leader's sweep step (leader.WorkFunc, last in the pass): at most every Sweep, per
// organisation, it queues the next page of open, unmerged incidents after the organisation's
// cursor with this pass's writer, within SweepBudget per pass. It returns only ctx's error; other
// failures are logged.
func (r *Runner) Work(ctx context.Context, w *leader.Writer) error { return r.sweep(ctx, w) }

// sweep is Work with any writer, bounded by SweepBudget (code review r1 #2): the organisation
// list, every pool wait and every organisation's page run under one deadline derived from ctx, and
// each page's rollback within sweepCleanup, so a slow or blocked sweep never holds the leader pass
// (nor, through it, the lease's progress) past SweepBudget + sweepCleanup. A sweep starts at most
// every Sweep with the organisation list (a cut list is retried on the next pass); a sweep the
// deadline cut keeps the organisations it did not page, the cut one moved to the back with its
// cursor, and the next pass resumes with them, before the interval. The cursor
// moves to the last incident queued (a full queue stops the page there); a short page queued whole
// wraps it to 0. The cursors reset at a term's start. A deadline stop is not an error: it is
// counted (dash_rca_stage1_sweep_cut_total) and logged once per cut.
func (r *Runner) sweep(ctx context.Context, w Writer) error {
	r.mu.Lock()
	if !r.termLocked(w) {
		r.mu.Unlock()
		return nil
	}
	resume := len(r.sweepLeft) > 0
	if !resume && !r.lastSweep.IsZero() && time.Since(r.lastSweep) < r.o.Sweep {
		r.mu.Unlock()
		return nil
	}
	r.mu.Unlock()
	sctx, cancel := context.WithTimeout(ctx, SweepBudget)
	defer cancel()
	cut := func(stage string, org core.OrgID) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		r.sweepCut.Inc()
		r.log.Info("rca_stage1_sweep_cut", "stage", stage, "org", org.String(), "budget_ms", SweepBudget.Milliseconds())
		return nil
	}
	if !resume {
		orgs, err := r.o.DB.AlertingOrgIDs(sctx)
		if err != nil {
			if sctx.Err() != nil {
				return cut("orgs", core.OrgID{})
			}
			r.log.Warn("rca_stage1_sweep_failed", "stage", "orgs", "error", err.Error())
			return nil
		}
		r.mu.Lock()
		if !r.termLocked(w) {
			r.mu.Unlock()
			return nil
		}
		// The interval starts once the list is read: a list the budget cut is retried on the next
		// pass (code review r2 #5).
		r.sweepLeft, r.lastSweep = orgs, time.Now()
		r.mu.Unlock()
	}
	for {
		r.mu.Lock()
		if !r.termLocked(w) || len(r.sweepLeft) == 0 {
			r.mu.Unlock()
			return nil
		}
		org := r.sweepLeft[0]
		after := r.cursor[org]
		r.mu.Unlock()
		var page []store.RCAOpenIncident
		err := sctx.Err()
		if err == nil {
			// The cleanup is bounded too (code review r2 #2): a rollback past sweepCleanup drops the
			// connection, so Postgres aborts the transaction and the sweep ends by SweepBudget +
			// sweepCleanup.
			err = r.o.DB.TxWith(sctx, org, store.TxOptions{RollbackLimit: sweepCleanup}, func(ctx context.Context, tx *store.OrgTx) error {
				if r.o.TestSweepHook != nil {
					r.o.TestSweepHook(ctx, org)
				}
				var err error
				page, err = tx.RCAOpenIncidentsAfter(ctx, after, r.o.Page)
				return err
			})
		}
		if err != nil && sctx.Err() != nil {
			// The organisation goes to the back with its cursor kept (code review r2 #3): the next
			// pass starts with the next organisation, and this one resumes after them.
			r.mu.Lock()
			if r.termLocked(w) && len(r.sweepLeft) > 0 && r.sweepLeft[0] == org {
				r.sweepLeft = append(r.sweepLeft[1:], org)
			}
			r.mu.Unlock()
			return cut("page", org)
		}
		r.mu.Lock()
		if !r.termLocked(w) {
			r.mu.Unlock()
			return nil
		}
		r.sweepLeft = r.sweepLeft[1:]
		if err != nil {
			r.mu.Unlock()
			r.log.Warn("rca_stage1_sweep_failed", "stage", "page", "org", org.String(), "error", err.Error())
			continue
		}
		cursor, full := after, false
		for _, inc := range page {
			if !r.addLocked(job{w: w, k: key{org, inc.ID}}) {
				r.dropped.Inc()
				full = true
				break
			}
			cursor = inc.Number
		}
		if !full && len(page) < r.o.Page {
			cursor = 0
		}
		r.cursor[org] = cursor
		r.mu.Unlock()
		r.signal()
	}
}

// errAbort ends a write that has nothing to write (its outcome is set).
var errAbort = errors.New("rca: nothing to write")

// analysis is what a run read in its snapshot.
type analysis struct {
	in        Inputs
	hash      []byte
	cands     []Candidate
	open      bool
	unchanged bool
	graph     incidents.Graph
}

// graphOf is the organisation's graph for a run; degraded when there is none (Graph nil, an error,
// or a nil graph).
func (r *Runner) graphOf(ctx context.Context, org core.OrgID) (incidents.Graph, bool) {
	if r.o.Graph == nil {
		return nil, true
	}
	g, err := r.o.Graph(ctx, org)
	if err != nil {
		r.graphDown.Inc()
		r.log.Warn("rca_stage1_graph_unavailable", "org", org.String(), "error", err.Error())
		return nil, true
	}
	if g == nil {
		return nil, true
	}
	return g, false
}

// inputs reads incident id's inputs in tx: its scope over g from its own entities, and the scope's
// onsets within [opened − Before, max(opened + After, last onset)].
func inputs(ctx context.Context, tx *store.OrgTx, inc store.RCAIncident, id uuid.UUID, g incidents.Graph, degraded bool) (Inputs, error) {
	own, err := tx.RCAIncidentEntities(ctx, id)
	if err != nil {
		return Inputs{}, err
	}
	scope, edges, capped := Scope(own, g)
	from := inc.OpenedAt.Add(-Before).UTC()
	to := inc.OpenedAt.Add(After)
	if inc.LastOnsetAt.After(to) {
		to = inc.LastOnsetAt
	}
	to = to.UTC()
	onsets, err := tx.RCAEntityOnsets(ctx, scope, from, to)
	if err != nil {
		return Inputs{}, err
	}
	return Inputs{Degraded: degraded, Capped: capped, From: from, To: to, Scope: scope, Edges: edges, Onsets: canonicalOnsets(onsets)}, nil
}

// sameUnit reports whether two nullable units are equal (nil equals nil).
func sameUnit(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

// analyse reads incident id's inputs in one snapshot and ranks them. It is unchanged when its run
// record has the same inputs hash and unit as the incident's applied origin and no result is
// pending (ADR-0082 decision B).
func (r *Runner) analyse(ctx context.Context, org core.OrgID, id uuid.UUID) (analysis, error) {
	var a analysis
	g, degraded := r.graphOf(ctx, org)
	a.graph = g
	err := r.o.DB.TxWith(ctx, org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		inc, ok, err := tx.RCAIncident(ctx, id, false)
		if err != nil || !ok || !inc.Open || inc.Merged {
			return err
		}
		a.open = true
		if a.in, err = inputs(ctx, tx, inc, id, g, degraded); err != nil {
			return err
		}
		a.hash = a.in.Hash()
		run, ok, err := tx.RCARun(ctx, id)
		if err != nil || !ok || !bytes.Equal(run.InputsHash, a.hash) || !sameUnit(run.Unit, inc.OriginUnit) {
			return err
		}
		n, err := tx.RCAPendingResults(ctx, id)
		a.unchanged = err == nil && n == 0
		return err
	})
	if err != nil {
		return analysis{}, err
	}
	if a.open {
		a.cands = Rank(a.in.Onsets, a.in.Edges)
	}
	return a, nil
}

// Analyse reads incident id's inputs in one snapshot and ranks them; ok is false when the incident
// is absent, resolved or merged. Two calls on the same data are equal (AI-002).
func (r *Runner) Analyse(ctx context.Context, org core.OrgID, id uuid.UUID) (Inputs, []Candidate, bool, error) {
	a, err := r.analyse(ctx, org, id)
	if err != nil {
		return Inputs{}, nil, false, err
	}
	return a.in, a.cands, a.open, nil
}

// hook calls TestHook (tests only).
func (r *Runner) hook(stage string) {
	if r.o.TestHook != nil {
		r.o.TestHook(stage)
	}
}

// RunOne runs stage 1 for incident id of org through w, within Budget (§4.2): the analysis in one
// snapshot; unchanged inputs end there; no write starts after WriteFrom; then, in w's fenced
// transaction, after the grouper's state row (FOR SHARE) and the incident (FOR SHARE), the inputs
// are read again (changed: stale, queued again) and one result (the top candidate, or a clear when
// there is none and the incident has an origin or a result pending) is written with the run
// record. The error is the failure behind a fenced, timeout, ambiguous or error outcome.
func (r *Runner) RunOne(ctx context.Context, w Writer, org core.OrgID, id uuid.UUID) (Outcome, error) {
	start := time.Now()
	ctx, cancel := context.WithTimeout(ctx, Budget)
	defer cancel()
	out, unit, err := r.runOne(ctx, start, w, org, id)
	took := time.Since(start)
	r.runs.WithLabelValues(string(out)).Inc()
	r.duration.Observe(took.Seconds())
	switch out {
	case Error, Ambiguous, Timeout:
		msg := ""
		if err != nil {
			msg = err.Error()
		}
		r.log.Warn("rca_stage1_failed", "org", org.String(), "incident", id.String(), "outcome", string(out), "duration_ms", took.Milliseconds(),
			"error", msg)
	default:
		r.log.Debug("rca_stage1_ran", "org", org.String(), "incident", id.String(), "outcome", string(out), "duration_ms", took.Milliseconds(),
			"unit", unit)
	}
	if out == Stale {
		r.Enqueue(w, org, []uuid.UUID{id})
	}
	return out, err
}

func (r *Runner) runOne(ctx context.Context, start time.Time, w Writer, org core.OrgID, id uuid.UUID) (Outcome, string, error) {
	a, err := r.analyse(ctx, org, id)
	switch {
	case err != nil && (store.IsTimeout(err) || ctx.Err() == context.DeadlineExceeded):
		return Timeout, "", err
	case err != nil && ctx.Err() != nil:
		return Fenced, "", err
	case err != nil:
		return Error, "", err
	case !a.open:
		return NotOpen, "", nil
	case a.unchanged:
		return Unchanged, "", nil
	}
	r.hook("analysed")
	if time.Since(start) > WriteFrom {
		return Timeout, "", fmt.Errorf("rca: analysis took %v, past the %v write start", time.Since(start).Round(time.Millisecond), WriteFrom)
	}
	var createdAt *time.Time
	if r.o.TestNow != nil {
		t := r.o.TestNow()
		createdAt = &t
	}
	out, unit, fnDone := Error, "", false
	err = w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		ok, err := tx.GrouperStateShare(ctx)
		if err != nil {
			return err
		}
		if !ok {
			out = NotOpen
			return errAbort
		}
		inc, ok, err := tx.RCAIncident(ctx, id, true)
		if err != nil {
			return err
		}
		if !ok || !inc.Open || inc.Merged {
			out = NotOpen
			return errAbort
		}
		in, err := inputs(ctx, tx, inc, id, a.graph, a.in.Degraded)
		if err != nil {
			return err
		}
		if !bytes.Equal(in.Hash(), a.hash) {
			out = Stale
			return errAbort
		}
		run := store.OriginRun{Incident: id, InputsHash: a.hash, EngineVersion: EngineVersion, Degraded: a.in.Degraded, Fencing: w.Fence().Token}
		if len(a.cands) == 0 {
			pending, err := tx.RCAPendingResults(ctx, id)
			if err != nil {
				return err
			}
			out = NoCandidate
			if inc.OriginUnit != nil || pending > 0 {
				if _, err := tx.InsertOriginResult(ctx, id, "", "", nil, nil, createdAt); err != nil {
					return err
				}
				out = Cleared
			}
		} else {
			top := a.cands[0]
			unit = Unit(top)
			explained, err := incidents.ValidateOrigin(unit, top.Entity, top.Explained)
			if err != nil {
				return err
			}
			onset := top.Onset
			if _, err := tx.InsertOriginResult(ctx, id, unit, top.Entity, explained, &onset, createdAt); err != nil {
				return err
			}
			run.Unit = &unit
			out = Written
		}
		if err := tx.RecordOriginRun(ctx, run); err != nil {
			return err
		}
		r.hook("before-commit")
		fnDone = true
		return nil
	})
	switch {
	case err == nil:
		return out, unit, nil
	case errors.Is(err, errAbort):
		return out, unit, nil
	case errors.Is(err, core.ErrFenced), errors.Is(err, leader.ErrNotLeader):
		return Fenced, unit, err
	case fnDone:
		return Ambiguous, unit, err
	case store.IsTimeout(err) || ctx.Err() == context.DeadlineExceeded:
		return Timeout, unit, err
	case ctx.Err() != nil:
		return Fenced, unit, err
	}
	return Error, unit, err
}
