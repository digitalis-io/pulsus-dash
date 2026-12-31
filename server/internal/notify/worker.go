package notify

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Options configure a Worker.
type Options struct {
	DB        *store.Db
	Secrets   *secrets.Store
	Egress    *egress.Client
	Redaction redact.Loader // the tenant policy cache; nil = a redact.NewLoader without metrics
	Templates Renderer      // the template engine (#573); required
	Workers   int           // concurrent runs, 1–256
	Poll      time.Duration // claim poll, ±20 % jitter
	PublicURL string
	Version   string
	Logger    *slog.Logger
	// Registerer receives the delivery metrics (nil: kept unregistered).
	Registerer prometheus.Registerer
	// Rand is the jitter source in [0, 1) (nil = math/rand/v2).
	Rand func() float64
	// HostLimits are alerting.delivery.host_limits (#633): the send log's destination host limits.
	HostLimits map[string]RateLimit
	// Now is the worker's clock for a render's RenderInput.At and DeliveryCtx.Now (nil = time.Now).
	Now func() time.Time

	hooks        hooks
	pauseRecheck time.Duration // how long a paused rule's job is deferred (tests; 0 = 30 s)
	ticketSettle time.Duration // how long a create without an answer holds its ticket's messages (tests; 0 = 5 min)
}

// hookPoint is a point of a run where a test hook is called.
type hookPoint int

const (
	hookClaimed            hookPoint = iota // the claim has committed, before the run decides anything
	hookBeforeCheck                         // after the load, before the local deadline check
	hookBeforeMark                          // after the check, before MarkSendStarted
	hookAfterMark                           // after the mark, before the send
	hookAfterSend                           // after the send, before the finalise
	hookFinalise                            // inside the finalise transaction, with the job and attempt rows locked
	hookInMark                              // inside the mark transaction, after the mark, before COMMIT
	hookClaimStart                          // a claim pass's entry for one organisation, after the organisation lookup, before its connection (info nil)
	hookLoadSecrets                         // inside the secrets' snapshot, after the contact point read, before the secrets are read
	hookBeforeSend                          // inside the send's UseAll, immediately before the strict-expiry check and the notifier call (#645)
	hookLimits                              // inside the mark transaction, after LimitsActive read the activation row (#633)
	hookBuckets                             // inside the mark transaction, before the send log's buckets are read (#633)
	hookBeforeSeq                           // inside the mark transaction of a GoneTracker's job, before its send sequence is taken (#662)
	hookLoadTemplates                       // inside the render's load transaction, before the contact point and library read (#628)
	hookAfterLoadTemplates                  // inside the render's load transaction, after that read, before the render (#628)
	hookGated                               // inside the mark transaction of an owner job, after its lineage was read FOR SHARE and found live (#703)
	hookAfterToken                          // after a token request's result, before its outcome is written or the mark (#602)
	hookNewLookup                           // inside the transaction of the new alerts' lookup, before its statement (#783)
)

// LibraryResolver is an optional method of Options.Templates (#628, *templates.Engine): the
// organisation's compiled template library from the rows the render's one statement read, cached
// by their ids and versions. A nil Library renders the defaults alone.
type LibraryResolver interface {
	ResolveLibrary(org core.OrgID, ts []model.NamedTemplate) model.Library
}

// HookInfo describes the run at a hook point.
type HookInfo struct {
	Job     uuid.UUID
	Token   int64
	Attempt int64
	Plains  []secrets.Plain
	// Local is the claim's local anchor (ClaimedJob.Local, #645).
	Local time.Time
	// SendDeadline is the deadline of the attempt's send, set as the send starts (#643): a test
	// job's is its local expiry.
	SendDeadline time.Time
	// FinaliseDeadline is the deadline of the finalise after the send, set as it starts (#716).
	FinaliseDeadline time.Time
}

// hooks are itest hooks; nil in production. at returning false ends the run there without
// finalising (a crash). finalised reports the rows the job's finaliser changed.
type hooks struct {
	at        func(p hookPoint, info *HookInfo) bool
	finalised func(info *HookInfo, rows int64)
}

const (
	maxClaim      = 32               // jobs claimed per organisation and pass
	orgCacheTTL   = 10 * time.Second // the organisation list's cache
	finaliseLimit = 5 * time.Second  // a job write's budget past cancellation; the floor of a send's finalise (#716)
	// finaliseMargin is kept between the end of a send's finalise and the claim's local deadline.
	finaliseMargin = time.Second
	claimLimit     = 10 * time.Second
)

// Worker claims and delivers jobs (ADR-0074). Every serve process runs one: claims are per
// organisation under RLS with FOR UPDATE SKIP LOCKED, so replicas share the queue.
type Worker struct {
	o         Options
	id        uuid.UUID
	m         *metrics
	logger    *slog.Logger
	redaction redact.Loader
	rand      func() float64

	slots    chan struct{} // one per run in flight
	muted    atomic.Int64  // the runs in flight of messages that only tell alerts after a mute (ADR-0098)
	wake     chan struct{}
	freed    chan struct{}
	stop     chan struct{} // closed by Shutdown: no more claims
	stopOnce sync.Once
	loopDone chan struct{} // closed when Run's claim loop has ended

	mu         sync.Mutex
	runs       sync.WaitGroup
	stopping   bool
	cancelRuns context.CancelFunc
	drained    atomic.Bool // the drain cancelled the runs in flight

	orgMu   sync.Mutex
	orgs    []core.OrgID
	orgsAt  time.Time
	running atomic.Bool
}

// NewWorker returns a worker and registers its metrics.
func NewWorker(o Options) (*Worker, error) {
	if o.DB == nil || o.Secrets == nil || o.Egress == nil {
		return nil, errors.New("notify: a worker needs the database, the secret store and the egress client")
	}
	if o.Templates == nil {
		return nil, errors.New("notify: a worker needs the template engine")
	}
	if o.Workers < 1 || o.Workers > 256 {
		return nil, fmt.Errorf("notify: workers %d outside 1–256", o.Workers)
	}
	if o.Poll <= 0 {
		o.Poll = time.Second
	}
	m, err := newMetrics(o.Registerer)
	if err != nil {
		return nil, fmt.Errorf("notify: metrics: %w", err)
	}
	id, err := core.NewID()
	if err != nil {
		return nil, fmt.Errorf("notify: worker id: %w", err)
	}
	w := &Worker{o: o, id: id, m: m, logger: o.Logger, redaction: o.Redaction, rand: o.Rand,
		slots: make(chan struct{}, o.Workers), wake: make(chan struct{}, 1), freed: make(chan struct{}, 1),
		stop: make(chan struct{}), loopDone: make(chan struct{})}
	if w.logger == nil {
		w.logger = slog.New(slog.DiscardHandler)
	}
	if w.redaction == nil {
		if w.redaction, err = redact.NewLoader(redact.LoaderOptions{Logger: w.logger}); err != nil {
			return nil, fmt.Errorf("notify: redaction: %w", err)
		}
	}
	if w.rand == nil {
		w.rand = rand.Float64
	}
	return w, nil
}

// Run claims and delivers until ctx ends or Shutdown is called, then waits for the runs in
// flight. When ctx ends, the runs in flight are cancelled (a hard stop); after Shutdown they are
// drained. Run is called once.
func (w *Worker) Run(ctx context.Context) {
	if !w.running.CompareAndSwap(false, true) {
		return
	}
	runCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	w.mu.Lock()
	w.cancelRuns = cancel
	w.mu.Unlock()
	bg, stopBG := context.WithCancel(ctx)
	var bgDone sync.WaitGroup
	bgDone.Add(1)
	go func() {
		defer bgDone.Done()
		if err := w.o.DB.ListenChannel(bg, core.NotifyDeliveryJobs, w.wake, w.wake); err != nil {
			w.logger.Warn("alerting_delivery_listen_failed", "error", err.Error())
		}
	}()
	w.claimLoop(ctx, runCtx)
	stopBG()
	close(w.loopDone)
	if ctx.Err() != nil {
		cancel()
	}
	w.runs.Wait()
	bgDone.Wait()
}

// Shutdown stops claiming and waits for the runs in flight until ctx ends (serve's drain,
// ADR-0073 §9 step 4); then it cancels them (a cancelled send is recorded and retried at once)
// and waits for their finalise.
func (w *Worker) Shutdown(ctx context.Context) error {
	w.stopOnce.Do(func() { close(w.stop) })
	select {
	case <-w.loopDone:
	case <-ctx.Done():
	}
	w.mu.Lock()
	w.stopping = true
	cancel := w.cancelRuns
	w.mu.Unlock()
	done := make(chan struct{})
	go func() {
		w.runs.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
	}
	w.drained.Store(true)
	if cancel != nil {
		cancel()
	}
	<-done
	return ctx.Err()
}

// claimLoop claims until ctx ends or Shutdown: a pass, then a wait for a NOTIFY, a freed slot or
// the jittered poll.
func (w *Worker) claimLoop(ctx, runCtx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-w.stop:
			return
		default:
		}
		if w.pass(ctx, runCtx) {
			continue // claimed jobs and slots are left: claim again at once
		}
		poll := time.Duration(float64(w.o.Poll) * (0.8 + 0.4*w.rand()))
		t := time.NewTimer(poll)
		select {
		case <-ctx.Done():
		case <-w.stop:
		case <-w.wake:
		case <-w.freed:
		case <-t.C:
		}
		t.Stop()
	}
}

// pass runs one claim per organisation (in random order) while slots are free. It reports
// whether it claimed jobs and slots are still free. Messages that only tell alerts after a mute get at most half of all slots, and one at the
// least, so however slow their receiver is a new alert finds a free one (ADR-0098).
func (w *Worker) pass(ctx, runCtx context.Context) bool {
	orgs, err := w.orgIDs(ctx)
	if err != nil {
		w.logger.Warn("alerting_delivery_orgs_failed", "error", err.Error())
		return false
	}
	claimed := false
	order := store.ClaimOrder{LatestKinds: latestKinds(), PassAfter: orderPassAfter}
	for _, i := range rand.Perm(len(orgs)) { // #nosec G404 -- a claim order, not a secret
		free := cap(w.slots) - len(w.slots)
		if free == 0 {
			return false
		}
		org := orgs[i]
		w.at(hookClaimStart, nil)
		t0 := time.Now()
		var jobs []store.ClaimedJob
		order.AfterMute = max(max(1, cap(w.slots)/2)-int(w.muted.Load()), 0)
		cctx, cancel := context.WithTimeout(ctx, claimLimit)
		err := w.o.DB.Tx(cctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			var err error
			jobs, err = tx.ClaimDeliveryJobs(ctx, w.id, min(free, maxClaim), order)
			return err
		})
		cancel()
		if err != nil {
			if ctx.Err() == nil {
				w.logger.Warn("alerting_delivery_claim_failed", "org", org.String(), "error", err.Error())
			}
			continue
		}
		for _, j := range jobs {
			claimed = true
			w.start(runCtx, org, j, t0)
		}
	}
	return claimed && cap(w.slots) > len(w.slots)
}

// start runs one claimed job on its own goroutine, in a slot. After Shutdown, the claim is
// released instead.
func (w *Worker) start(ctx context.Context, org core.OrgID, j store.ClaimedJob, t0 time.Time) {
	w.mu.Lock()
	if w.stopping {
		w.mu.Unlock()
		w.releaseClaim(ctx, org, j)
		return
	}
	w.runs.Add(1)
	w.mu.Unlock()
	w.slots <- struct{}{}
	if j.AfterMute {
		w.muted.Add(1)
	}
	go func() {
		defer func() {
			if j.AfterMute {
				w.muted.Add(-1)
			}
			<-w.slots
			w.runs.Done()
			select {
			case w.freed <- struct{}{}:
			default:
			}
		}()
		w.run(ctx, org, j, t0)
	}()
}

// orgIDs returns the live organisations, cached for at most 10 s.
func (w *Worker) orgIDs(ctx context.Context) ([]core.OrgID, error) {
	w.orgMu.Lock()
	defer w.orgMu.Unlock()
	if w.orgs != nil && time.Since(w.orgsAt) < orgCacheTTL {
		return w.orgs, nil
	}
	ids, err := w.o.DB.AlertingOrgIDs(ctx)
	if err != nil {
		return nil, err
	}
	w.orgs, w.orgsAt = ids, time.Now()
	return ids, nil
}

// Prune deletes, per organisation, at most 10 000 jobs finished more than keep ago (serve's
// 24 h maintenance loop).
func (w *Worker) Prune(ctx context.Context, keep time.Duration) (int64, error) {
	return PruneJobs(ctx, w.o.DB, keep)
}

// PruneJobs deletes every organisation's delivery jobs finished more than keep ago, and its hourly
// delivery counts older than 8 days (#765), and its old tickets (#757); it returns the jobs deleted. It needs no
// worker: serve runs it in the daily maintenance whether delivery is enabled or not (#601).
func PruneJobs(ctx context.Context, db *store.Db, keep time.Duration) (int64, error) {
	orgs, err := db.AlertingOrgIDs(ctx)
	if err != nil {
		return 0, err
	}
	var total int64
	var errs []error
	for _, org := range orgs {
		err := db.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			n, err := tx.PruneDeliveryJobs(ctx, keep)
			if err != nil {
				return err
			}
			total += n
			if _, err = tx.PruneTickets(ctx); err != nil {
				return err
			}
			_, err = tx.PruneHourCounts(ctx)
			return err
		})
		if err != nil {
			errs = append(errs, err)
		}
	}
	return total, errors.Join(errs...)
}

// at calls the test hook; true (go on) without one.
func (w *Worker) at(p hookPoint, info *HookInfo) bool {
	if w.o.hooks.at == nil {
		return true
	}
	return w.o.hooks.at(p, info)
}
