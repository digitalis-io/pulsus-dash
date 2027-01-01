// Package dispatch is the notification producer (#601, T16 §4.8, ADR-0076): the alerting
// leader's second step after the evaluator. Each pass ingests the alert_events outbox into
// episodes and aggregation groups, then flushes the groups whose deadline passed: each deadline
// W is decided as of W, recorded in nflog under a lineage, and handed to delivery as
// delivery_jobs, all in one fenced, organisation-bound transaction. Nothing is kept in memory
// between passes but an organisation cursor and the gauges' clock, so a new leader resumes the
// durable groups where the last one stopped.
package dispatch

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

const (
	// defaultBudget bounds one pass; ingest gets at most a third of it, flush the rest.
	defaultBudget = 1500 * time.Millisecond
	// ingestBatch is the most events one organisation's ingest folds per pass; a batch that misses
	// its share of the budget halves the organisation's next batch, down to one event, and a quick
	// one doubles it back.
	ingestBatch    = 1000
	minIngestBatch = 1
	// dueBatch is the most due groups taken per organisation and round.
	dueBatch = 20
	// maxDeadlines is the most deadlines one group is flushed through per pass (catch-up).
	maxDeadlines = 10
	// orgsEvery is how long the organisation list is cached.
	orgsEvery = 10 * time.Second
	// gaugesEvery is the gauges' refresh interval.
	gaugesEvery = 15 * time.Second
	// noReceiverLogEvery bounds alerting_dispatch_no_receiver to one line per organisation.
	noReceiverLogEvery = time.Hour
	// The retention run (#601 §4.7): consumed events are kept 7 days; nflog rows and lineages
	// RepeatInterval + 24 h; at most pruneBatch rows per organisation and table.
	keepEvents = 7 * 24 * time.Hour
	keepNflog  = 24 * time.Hour
	// keepRuleRoutes is how long a rule_routes row of a deleted rule or a gone route is kept (#635).
	keepRuleRoutes = 30 * 24 * time.Hour
	pruneBatch     = 10000
	// pruneSilences is the most silences, each with up to 400 windows, that one transaction deletes.
	pruneSilences = 100
	// grouperHardCap bounds how long a consumed transition event waits above the incident
	// grouper's cursor (#678 §4.4): past it the grouper is marked failed and the event is pruned.
	grouperHardCap = keepEvents + 7*24*time.Hour
	// defaultJobLifetime is a delivery job's lifetime when Options.JobLifetime is 0.
	defaultJobLifetime = 24 * time.Hour
	// cutChunkKeys is the most open alert keys one switch transaction places (#635 §4.4).
	cutChunkKeys = 2000
	// progressEvery is how often an organisation's completed flush passes are stamped (#577: the
	// watchdog's dispatch_stalled reads the stamp).
	progressEvery = 10 * time.Second
)

// Timing are a route's group timings (T16 §4.8): the first deadline of a group is GroupWait
// after its first episode became visible, the next ones GroupInterval apart; an unchanged firing
// set is sent again after RepeatInterval.
type Timing = policy.Timing

// DefaultTiming are the interim route's timings (T16 §4.8), used by an organisation at policy
// version 0; a routed organisation takes its policy's (#575).
var DefaultTiming = policy.DefaultTiming

// noLimit and farFuture are "no E_B" and "no B" (no cut pending).
const noLimit = int64(1<<63 - 1)

var farFuture = time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC)

// cut is an organisation's pending switch (§4.1), in memory for the term: the boundary B (the
// leader's clock when it was assigned), E_B (the organisation's newest event id then) and P (the
// head it switches to).
type cut struct {
	b  time.Time
	eb int64
	p  int64
	// chunked is a durable cut (#635 §4.4): the organisation is frozen (no ingest, no flush) until
	// it completes; chunks counts the chunks this term committed.
	chunked bool
	planned bool
	chunks  int
}

// Options configure a Dispatcher.
type Options struct {
	DB *store.Db
	// Clock is the lease's Postgres clock (lease.PGClock.Now); default time.Now.
	Clock func() time.Time
	// PublicURL is server.public_url: the alerts' generator URL ("" leaves it empty).
	PublicURL string
	// JobLifetime is alerting.delivery.job_lifetime (default 24 h).
	JobLifetime time.Duration
	// Timing are the default route's timings (default DefaultTiming).
	Timing Timing
	// HostLimits are alerting.delivery.host_limits (#633): the destination host limits.
	HostLimits map[string]RateLimit
	// Budget bounds one pass (default 1.5 s).
	Budget time.Duration
	// DeliveryPoll is alerting.delivery.poll (default 1 s): the heartbeat's budget (#645) is
	// derived from it.
	DeliveryPoll time.Duration
	Logger       *slog.Logger
	Registerer   prometheus.Registerer
	// Owners is the ownership seam of owner-of-origin routing (#703); nil: no owner is known and an
	// owner-of-origin group pages its route's receiver.
	Owners Owners
	// TestDBNow, tests only (nil in production), replaces Postgres now() as the incident grouper's
	// failure time in the retention run (#678 §4.4), and as the time by which silences hold and looks are due (ADR-0098): the
	// SQL takes it as an explicit parameter.
	TestDBNow func() time.Time
}

// Dispatcher is the leader's dispatcher. Work is called by one pass at a time.
type Dispatcher struct {
	o   Options
	log *slog.Logger
	m   *metrics

	mu         sync.Mutex
	fence      core.Fence
	cursor     int
	orgs       []core.OrgID
	orgsAt     time.Time
	gaugesAt   time.Time
	noReceiver map[core.OrgID]time.Time
	batch      map[core.OrgID]int
	// stalled marks the groups whose last flush attempt failed (a timeout, a Postgres error): the
	// next passes visit the organisation's other due groups first, then retry one stalled group
	// per pass, in turn (stallCursor, by group hash), at its unchanged deadline. Cleared by a flush
	// that commits.
	stalled     map[groupRef]bool
	stallCursor map[core.OrgID][32]byte
	// stallTries counts a stalled group's consecutive leading attempts; every third one runs
	// with the normal fenced deadline instead of the cap. Cleared by a flush that commits.
	stallTries map[groupRef]int
	pruneBatch int // the retention allowance per organisation and table (itests lower it)
	// cutChunk is the most open alert keys one switch transaction places (#635 §4.4): a switch
	// over more is a chunked cut (cutChunkKeys; itests raise it to force the atomic switch).
	cutChunk int
	// cuts are the organisations' pending switches (§4.1), for this term only: a new term assigns
	// its own B. pendingSince is when the term first saw each organisation's head ahead.
	cuts         map[core.OrgID]*cut
	pendingSince map[core.OrgID]time.Time
	cache        *policy.Cache
	// termStamped marks the organisations whose term-start capability write committed in this
	// term; stampedAt is each organisation's last progress stamp (#577).
	termStamped map[core.OrgID]bool
	stampedAt   map[core.OrgID]time.Time
	// hb is the heartbeat's budget for the delivery poll (#645).
	hb core.HeartbeatBudget
	// limitsState is the rate-limit activation state the last pass read (#633; "" none yet).
	limitsState string
	// webhookAuthState is webhook_auth_v1's activation state the last pass read (#602; "" none yet).
	webhookAuthState string
	// holdFrom is, per organisation whose ingest waits for the incident grouper, the visibility of
	// the first event held (#694: dash_alerting_incident_route_hold_seconds).
	holdFrom map[core.OrgID]time.Time
	// owners calls the ownership seam (#703; nil when Options.Owners is unset); views are this
	// pass's ownership views, read once per organisation; ownerOrgs the organisations whose routed
	// version has an owner-of-origin node, as last seen.
	owners    *ownerCaller
	views     map[core.OrgID]passView
	ownerOrgs map[core.OrgID]bool
	// silences are the silences as they were read last, by organisation (ADR-0098). lookTries marks the groups whose last look
	// failed, with the number of tries, for this term; lookCursor is the one tried again last; lookLate is how late the oldest look of
	// an organisation is after its looks of this pass.
	silences   map[core.OrgID]*orgSilences
	lookTries  map[groupRef]int
	lookCursor map[core.OrgID][32]byte
	lookLate   map[core.OrgID]time.Duration
	// marks are what the marks of silenced alerts were compared with last, by organisation, for this term.
	marks map[core.OrgID]*orgMarks

	hooks hooks
}

// groupRef names a group across organisations.
type groupRef struct {
	org  core.OrgID
	hash [32]byte
}

// stalledOf lists the organisation's stalled groups in group-hash order.
func (d *Dispatcher) stalledOf(org core.OrgID) [][32]byte {
	var out [][32]byte
	for g := range d.stalled {
		if g.org == org {
			out = append(out, g.hash)
		}
	}
	slices.SortFunc(out, func(a, b [32]byte) int { return bytes.Compare(a[:], b[:]) })
	return out
}

// nextStalled is the organisation's stalled group whose turn it is: the first after the cursor
// in group-hash order, wrapping. It does not move the cursor: the caller moves it (stallCursor)
// only when an eligible attempt starts, once per organisation and pass, so with an unchanged
// stalled set every stalled group gets a turn within as many passes as there are stalled groups.
func (d *Dispatcher) nextStalled(org core.OrgID) ([32]byte, bool) {
	list := d.stalledOf(org)
	if len(list) == 0 {
		return [32]byte{}, false
	}
	cur, had := d.stallCursor[org]
	next := list[0]
	if had {
		for _, h := range list {
			if bytes.Compare(h[:], cur[:]) > 0 {
				next = h
				break
			}
		}
	}
	return next, true
}

// hookPoint is an itest hook's place in a pass.
type hookPoint int

const (
	hookIngestBeforeCommit  hookPoint = iota // inside the ingest transaction, after its writes
	hookIngestCommitted                      // after an ingest that folded events committed
	hookFlushAfterNflog                      // inside a flush transaction, after an nflog row
	hookFlushBeforeSnapshot                  // inside a flush transaction, before the route snapshot
	hookFlushCommitted                       // after a flush that wrote a row committed
	hookCutAssigned                          // inside an ingest transaction, after it assigned the organisation's boundary B
	hookSwitchBeforeCommit                   // inside a switch transaction, after its writes
	hookSwitchCommitted                      // after a switch committed
	hookPolicyRead                           // inside an ingest transaction, after the policy state was read
	hookBeforeEnqueue                        // inside an ingest transaction, after the heartbeat's clock read, before its enqueue
	hookInhibitLocked                        // inside a flush transaction, after the sources' rule rows were locked FOR SHARE (#635)
	hookChunkBeforeCommit                    // inside a chunk transaction of a chunked switch, after its writes; reason: the chunk number (#635)
	hookChunkCommitted                       // after a chunk of a chunked switch committed; reason: the chunk number (#635)
	hookPlanStep                             // a chunked cut's steps (#635 A1-3): before its recording ("begin") and after it committed ("recorded"); after the partial-plan cleanup ("cleaned"), the plan's snapshot read ("snapshot") and each plan batch ("batch")
	hookSilencesLock                         // inside a flush or look transaction, before the lock of the silences is taken (ADR-0098)
	hookSilencesRead                         // the same, after the active silences were read
	hookLookFree                             // inside a look's transaction that found a mute gone, before the group is decided; reason: the group key
	hookWakeBeforeCommit                     // inside the transaction that wakes the groups of changed silences, after its writes
	hookMarksBeforeCommit                    // inside a transaction that writes marks of silenced alerts, after its writes
	hookMarksWritten                         // after an organisation's marks were compared and what differed was written
)

// hooks are itest hooks; nil in production. An error from at inside a transaction rolls it back.
type hooks struct {
	at func(ctx context.Context, p hookPoint, reason string) error
	// enqueued gets each heartbeat enqueue's freshness (#645).
	enqueued func(fresh bool)
}

func (h hooks) call(ctx context.Context, p hookPoint, reason string) error {
	if h.at == nil {
		return nil
	}
	return h.at(ctx, p, reason)
}

// New returns a dispatcher over o.DB, registering its metrics on o.Registerer (none when nil).
func New(o Options) (*Dispatcher, error) {
	if o.DB == nil {
		return nil, errors.New("dispatch: no database")
	}
	if o.Clock == nil {
		o.Clock = time.Now
	}
	if o.Timing == (Timing{}) {
		o.Timing = DefaultTiming
	}
	if o.Budget <= 0 {
		o.Budget = defaultBudget
	}
	if o.JobLifetime <= 0 {
		o.JobLifetime = defaultJobLifetime
	}
	if o.DeliveryPoll <= 0 {
		o.DeliveryPoll = time.Second
	}
	logger := o.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	m, err := newMetrics(o.Registerer)
	if err != nil {
		return nil, fmt.Errorf("dispatch: metrics: %w", err)
	}
	d := &Dispatcher{o: o, log: logger, m: m, noReceiver: map[core.OrgID]time.Time{}, batch: map[core.OrgID]int{}, stalled: map[groupRef]bool{},
		stallCursor: map[core.OrgID][32]byte{}, stallTries: map[groupRef]int{},
		pruneBatch: pruneBatch, cutChunk: cutChunkKeys, cuts: map[core.OrgID]*cut{}, pendingSince: map[core.OrgID]time.Time{}, cache: policy.NewCache(),
		termStamped: map[core.OrgID]bool{}, stampedAt: map[core.OrgID]time.Time{}, hb: core.NewHeartbeatBudget(o.DeliveryPoll),
		holdFrom: map[core.OrgID]time.Time{}, views: map[core.OrgID]passView{}, ownerOrgs: map[core.OrgID]bool{},
		silences: map[core.OrgID]*orgSilences{}, lookTries: map[groupRef]int{}, lookCursor: map[core.OrgID][32]byte{}, lookLate: map[core.OrgID]time.Duration{},
		marks: map[core.OrgID]*orgMarks{}}
	if o.Owners != nil {
		d.owners = newOwnerCaller(o.Owners, m, OwnerTimeout)
	}
	return d, nil
}

// writer is the term's fenced writer (*leader.Writer; the itests' own).
type writer interface {
	Fence() core.Fence
	Write(ctx context.Context, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error
}

// Work is the leader's dispatch pass (leader.WorkFunc): ingest, then flush, within the budget. A
// fenced or ended term is returned as it is and ends the term's state; every other failure is
// counted, logged and left for the next pass.
// now reads the clock at stored precision: B and every due check use it (see pgTime).
func (d *Dispatcher) now() time.Time { return pgTime(d.o.Clock()) }

func (d *Dispatcher) Work(ctx context.Context, w *leader.Writer) error { return d.work(ctx, w) }

// fatal reports whether err ends the pass: the term ended, or the pass was cancelled.
func fatal(ctx context.Context, err error) bool {
	return errors.Is(err, core.ErrFenced) || errors.Is(err, leader.ErrNotLeader) || ctx.Err() != nil
}

func (d *Dispatcher) work(ctx context.Context, w writer) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if f := w.Fence(); f != d.fence {
		d.endTermLocked()
		d.fence = f
	}
	start := time.Now()
	d.beginPass()
	d.activate(ctx)
	orgs, err := d.orgList(ctx)
	if err != nil {
		if fatal(ctx, err) {
			return d.stop(err)
		}
		d.failed("orgs", core.OrgID{}, err)
		return nil
	}
	if len(orgs) == 0 {
		return nil
	}
	d.cursor %= len(orgs)
	order := append(append([]core.OrgID(nil), orgs[d.cursor:]...), orgs[:d.cursor]...)
	d.cursor = (d.cursor + 1) % len(orgs)

	// Ingest: at most one batch per organisation, each bounded by what is left of the ingest
	// share (a third of the budget), so a slow backlog never eats the flush's share.
	ingestEnd := start.Add(d.o.Budget / 3)
	for _, org := range order {
		left := time.Until(ingestEnd)
		if left <= 0 {
			break
		}
		if err := d.ingest(ctx, w, org, left, true); err != nil {
			if fatal(ctx, err) {
				return d.stop(err)
			}
			d.failed("ingest", org, err)
		}
	}

	// The marks of silenced alerts, while the copies of those that have ended are still there.
	if err := d.markSilenced(ctx, w, order); err != nil {
		return d.stop(err)
	}

	// Flush: the rest of the budget, and never less than its two thirds, round-robin over the
	// organisations, at most dueBatch groups per organisation and round, each through at most
	// maxDeadlines deadlines; the budget is checked before every deadline. Groups whose last
	// attempt failed (stalled) are kept out of the healthy rounds. Each organisation's flush phase
	// starts with a leading turn: exactly one flush (one deadline, no catch-up) of one stalled
	// group, the next in turn (nextStalled); the cursor moves when that attempt starts. With an
	// unchanged stalled set every stalled group gets a turn within as many passes as there are
	// stalled groups, however busy the healthy groups are. The attempt runs under the normal
	// fenced deadline when no healthy group is due (the same due query) and on every third
	// consecutive leading attempt of the group; otherwise it is capped at half of what is left of
	// the flush budget, so a group that keeps timing out never takes more than half and the
	// healthy groups keep progressing. After the turn the group sits out the healthy rounds of the
	// pass (its catch-up runs in the healthy path of later passes), except that a group the cap cut
	// short may take the trailing retry: when no healthy group is left and budget remains, one
	// stalled group is retried with the normal deadline. A stalled group keeps its deadline.
	flushEnd := time.Now().Add(max(time.Until(start.Add(d.o.Budget)), d.o.Budget*2/3))
	if err := d.flushRounds(ctx, w, order, flushEnd, d.before, true); err != nil {
		return d.stop(err)
	}
	// The switch, or, when pre-B work is left (a pre-B group failed or is still due), the cut is
	// dropped (R4-1): the organisation's normal pass under its routed version runs now, with no E_B
	// or B limit, and the next pass assigns a fresh B.
	var dropped []core.OrgID
	for _, org := range order {
		if d.cuts[org] == nil {
			continue
		}
		chunked := d.cuts[org].chunked
		drop, err := d.trySwitch(ctx, w, org)
		if err != nil {
			if fatal(ctx, err) {
				return d.stop(err)
			}
			if chunked || d.cuts[org] == nil {
				// A chunked cut's failure: its durable row is resumed next pass (or term); the
				// organisation stays frozen meanwhile.
				d.failed("cutover", org, err)
				delete(d.cuts, org)
				continue
			}
			// A failed switch (its commit may even have landed) is handled as the stall: B, E_B and
			// the target are dropped, the normal pass runs under the durable routed version, and the
			// next pass reads the head and the routed version afresh and assigns a fresh B.
			d.failed("cutover", org, err)
			d.m.cutover.WithLabelValues("failed").Inc()
			d.m.deferCut.Inc()
			delete(d.cuts, org)
			dropped = append(dropped, org)
			continue
		}
		if drop {
			dropped = append(dropped, org)
		}
	}
	if len(dropped) > 0 {
		for _, org := range dropped {
			if err := d.ingest(ctx, w, org, max(time.Until(flushEnd)/3, d.o.Budget/10), false); err != nil {
				if fatal(ctx, err) {
					return d.stop(err)
				}
				d.failed("ingest", org, err)
			}
		}
		end := time.Now().Add(max(time.Until(flushEnd), d.o.Budget/3))
		if err := d.flushRounds(ctx, w, dropped, end, func(core.OrgID) time.Time { return farFuture }, false); err != nil {
			return d.stop(err)
		}
	}
	// The digests (#633 §4.3): what is left of the flush budget, at least a tenth of the budget.
	if err := d.flushDigests(ctx, w, order, time.Now().Add(max(time.Until(flushEnd), d.o.Budget/10))); err != nil {
		return d.stop(err)
	}
	d.refreshGauges(ctx, orgs)
	var oldest time.Duration
	for _, at := range d.pendingSince {
		oldest = max(oldest, time.Since(at))
	}
	d.m.pending.Set(oldest.Seconds())
	return nil
}

// flushRounds is the flush phase over order until flushEnd (see work); before(org) bounds the
// deadlines taken (B while a cut is pending). With looks, those of muted groups come after the first round (ADR-0098): so
// new alerts are always first, and looks go on however many deadlines are due. A fenced or ended term, or a cancelled
// pass, is returned.
func (d *Dispatcher) flushRounds(ctx context.Context, w writer, order []core.OrgID, flushEnd time.Time, before func(core.OrgID) time.Time,
	looks bool) error {
	inBudget := func() bool { return time.Now().Before(flushEnd) }
	skip := make(map[core.OrgID][][32]byte, len(order))
	started := map[core.OrgID]bool{}    // the organisation's leading stalled turn was taken
	tail := map[core.OrgID]bool{}       // the organisation's trailing stalled retry was taken
	capped := map[core.OrgID][32]byte{} // a group the cap cut short in the leading turn
	cappedOK := map[core.OrgID]bool{}   // capped holds one
	failedOrg := map[core.OrgID]bool{}  // a flush or due read of the organisation failed this pass
	drained := map[core.OrgID]bool{}    // the organisation had no healthy due group left this pass
	// attempt flushes one deadline of gh; limit > 0 bounds it. It reports whether it committed.
	attempt := func(org core.OrgID, gh [32]byte, limit time.Duration) (bool, bool, error) {
		ref := groupRef{org, gh}
		fctx, cancel := ctx, context.CancelFunc(func() {})
		if limit > 0 {
			fctx, cancel = context.WithTimeout(ctx, limit)
		}
		again, err := d.flush(fctx, w, org, gh)
		cancel()
		if err != nil {
			if fatal(ctx, err) {
				return false, false, err
			}
			d.failed("flush", org, err)
			failedOrg[org] = true
			d.stalled[ref] = true
			return false, false, nil
		}
		delete(d.stalled, ref)
		delete(d.stallTries, ref)
		return true, again, nil
	}
	// run flushes one group through its due deadlines (the healthy path, with catch-up).
	run := func(org core.OrgID, gh [32]byte) error {
		skip[org] = append(skip[org], gh)
		for range maxDeadlines {
			if !inBudget() {
				return nil
			}
			ok, again, err := attempt(org, gh, 0)
			if err != nil || !ok || !again {
				return err
			}
		}
		return nil
	}
	healthyDue := func(org core.OrgID) ([][32]byte, error) {
		excl := append(append([][32]byte(nil), skip[org]...), d.stalledOf(org)...)
		return d.due(ctx, org, excl, before(org))
	}
	for more := true; more && inBudget(); {
		more = false
		for _, org := range order {
			if !inBudget() {
				break
			}
			if !started[org] {
				started[org] = true
				if gh, ok := d.nextStalled(org); ok {
					healthy, err := healthyDue(org)
					if err != nil {
						if fatal(ctx, err) {
							return err
						}
						d.failed("due", org, err)
						failedOrg[org] = true
						continue
					}
					if !inBudget() {
						break
					}
					ref := groupRef{org, gh}
					d.stallCursor[org] = gh // the eligible attempt starts: the cursor moves
					d.stallTries[ref]++
					limit := time.Until(flushEnd) / 2
					if len(healthy) == 0 || d.stallTries[ref]%3 == 0 {
						limit = 0 // the normal fenced deadline
					}
					more = true
					ok, _, err := attempt(org, gh, limit)
					if err != nil {
						return err
					}
					if !ok && limit > 0 {
						capped[org], cappedOK[org] = gh, true // may take the trailing retry
					} else {
						skip[org] = append(skip[org], gh) // catch-up waits for the healthy path
					}
					if !inBudget() {
						break
					}
				}
			}
			due, err := healthyDue(org)
			if err != nil {
				if fatal(ctx, err) {
					return err
				}
				d.failed("due", org, err)
				failedOrg[org] = true
				continue
			}
			if len(due) == 0 {
				drained[org] = true
			}
			if len(due) == 0 && !tail[org] {
				// No healthy due group left: one stalled group, with the normal deadline: the
				// one the cap cut short in this pass, else the next in turn not yet tried.
				tail[org] = true
				switch gh, ok := d.nextStalled(org); {
				case cappedOK[org]:
					due = [][32]byte{capped[org]}
				case ok && !slices.Contains(skip[org], gh):
					d.stallCursor[org] = gh
					due = [][32]byte{gh}
				}
			}
			for _, gh := range due {
				more = true
				if err := run(org, gh); err != nil {
					return err
				}
			}
		}
		if looks {
			looks = false
			if err := d.looks(ctx, w, order, failedOrg); err != nil {
				return err
			}
		}
	}
	if err := d.stampProgress(ctx, w, order, drained, failedOrg); err != nil {
		return err
	}
	return nil
}

// stampProgress stamps the organisations whose flush pass completed (no healthy due group left,
// nothing failed, no look much too late), each at most every 10 s, in one fenced write each (#577: dispatch_stalled). A
// fenced or ended term is returned; any other failure is counted and left for the next pass.
func (d *Dispatcher) stampProgress(ctx context.Context, w writer, order []core.OrgID, drained, failedOrg map[core.OrgID]bool) error {
	token := w.Fence().Token
	for _, org := range order {
		if !drained[org] || failedOrg[org] || d.lookLate[org] > lookOverdue {
			continue
		}
		if at, ok := d.stampedAt[org]; ok && time.Since(at) < progressEvery {
			continue
		}
		frozen := false
		err := w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			if err := tx.MarkDispatcher(ctx); err != nil { // dispatch_state is guarded (#575)
				return err
			}
			// An unfinished chunked cut stamps no progress (#635 A1-4): its organisation flushes
			// nothing, so dispatch_stalled fires when the cut is stuck.
			var err error
			if frozen, err = tx.CutFrozen(ctx); err != nil || frozen {
				return err
			}
			return tx.StampFlushProgress(ctx, token)
		})
		if err != nil {
			if fatal(ctx, err) {
				return err
			}
			d.failed("stamp", org, err)
			continue
		}
		if !frozen {
			d.stampedAt[org] = time.Now()
		}
	}
	return nil
}

// beginPass starts a pass: the ownership views are read afresh (#703).
func (d *Dispatcher) beginPass() { d.views = map[core.OrgID]passView{} }

// stop ends the term's state on a fenced or ended term and returns err.
func (d *Dispatcher) stop(err error) error {
	if errors.Is(err, core.ErrFenced) || errors.Is(err, leader.ErrNotLeader) {
		d.endTermLocked()
	}
	return err
}

// EndTerm forgets the term's state and zeroes the gauges (the term ended, or serve shuts down).
func (d *Dispatcher) EndTerm() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.endTermLocked()
}

func (d *Dispatcher) endTermLocked() {
	d.fence, d.cursor, d.orgs, d.orgsAt, d.gaugesAt = core.Fence{}, 0, nil, time.Time{}, time.Time{}
	clear(d.stalled)
	clear(d.stallCursor)
	clear(d.stallTries)
	clear(d.cuts)
	clear(d.pendingSince)
	clear(d.termStamped)
	clear(d.stampedAt)
	clear(d.holdFrom)
	clear(d.silences)
	clear(d.lookTries)
	clear(d.lookCursor)
	clear(d.lookLate)
	clear(d.marks)
	d.m.active.Set(0)
	d.m.unreadable.Set(0)
	d.m.muted.WithLabelValues("silence").Set(0)
	d.m.lookOverdue.Set(0)
	d.m.groups.Set(0)
	d.m.pending.Set(0)
}

// through is the newest event the organisation's ingest may fold: E_B while a cut is pending.
func (d *Dispatcher) through(org core.OrgID) int64 {
	if c := d.cuts[org]; c != nil {
		return c.eb
	}
	return noLimit
}

// before bounds the organisation's deadlines: B while a cut is pending; none at all while a
// chunked cut runs (the organisation is frozen, #635 §4.4).
func (d *Dispatcher) before(org core.OrgID) time.Time {
	if c := d.cuts[org]; c != nil {
		if c.chunked {
			return time.Time{}
		}
		return c.b
	}
	return farFuture
}

// assignCut reads the organisation's routed version and head in the ingest transaction, in the
// organisation's own turn (§4.1 step 1): a head ahead without a cut gets one, B the leader's clock
// and E_B the newest event id; a head no longer ahead (switched, by this term or another) ends
// the cut. An organisation without a policy costs this one read.
func (d *Dispatcher) assignCut(ctx context.Context, tx *store.OrgTx, org core.OrgID) error {
	routed, head, err := tx.OrgPolicyState(ctx)
	if err != nil {
		return err
	}
	if err := d.hooks.call(ctx, hookPolicyRead, org.String()); err != nil {
		return err
	}
	// A durable chunked cut (#635 §4.4), this term's or an earlier one's: resumed with its stored B,
	// E_B and target.
	dc, err := tx.DispatchCut(ctx)
	if err != nil {
		return err
	}
	if dc.Active {
		if c := d.cuts[org]; c == nil || !c.chunked || c.p != dc.Target || !c.b.Equal(dc.B) {
			d.cuts[org] = &cut{b: dc.B, eb: dc.EB, p: dc.Target, chunked: true, planned: dc.Planned}
		}
		if _, ok := d.pendingSince[org]; !ok {
			d.pendingSince[org] = time.Now()
		}
		return nil
	}
	if head <= routed {
		delete(d.cuts, org)
		delete(d.pendingSince, org)
		return nil
	}
	if _, ok := d.pendingSince[org]; !ok {
		d.pendingSince[org] = time.Now()
	}
	if d.cuts[org] != nil {
		return nil
	}
	eb, err := tx.OrgMaxEventID(ctx)
	if err != nil {
		return err
	}
	d.cuts[org] = &cut{b: d.now(), eb: eb, p: head}
	return d.hooks.call(ctx, hookCutAssigned, org.String())
}

// orgList is the organisations (alerting_org_ids), cached 10 s.
func (d *Dispatcher) orgList(ctx context.Context) ([]core.OrgID, error) {
	if d.orgs != nil && time.Since(d.orgsAt) < orgsEvery {
		return d.orgs, nil
	}
	orgs, err := d.o.DB.AlertingOrgIDs(ctx)
	if err != nil {
		return nil, err
	}
	d.orgs, d.orgsAt = orgs, time.Now()
	return orgs, nil
}

// due reads the organisation's due groups before before, except those already handled in this
// pass.
func (d *Dispatcher) due(ctx context.Context, org core.OrgID, skip [][32]byte, before time.Time) ([][32]byte, error) {
	now := d.now()
	var out [][32]byte
	err := d.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, err = tx.DueNotifyGroups(ctx, now, before, dueBatch, skip)
		return err
	})
	return out, err
}

// failed counts and logs a failed step of a pass (no labels, URLs or bodies).
func (d *Dispatcher) failed(stage string, org core.OrgID, err error) {
	d.m.failed.WithLabelValues(stage).Inc()
	d.log.Warn("alerting_dispatch_failed", "stage", stage, "org", org.String(), "error", err.Error())
}

// refreshGauges reads every organisation's groups, at most every 15 s.
func (d *Dispatcher) refreshGauges(ctx context.Context, orgs []core.OrgID) {
	if !d.gaugesAt.IsZero() && time.Since(d.gaugesAt) < gaugesEvery {
		return
	}
	d.gaugesAt = time.Now()
	var groups int64
	for _, org := range orgs {
		err := d.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			p, err := tx.DispatchProbe(ctx)
			if err != nil {
				return err
			}
			groups += p.Groups
			// For the gauge of the silences that can't be read, which no deadline may ask for.
			now := d.now()
			if t := d.testNow(); t != nil {
				now = *t
			}
			_, err = d.activeSilences(ctx, tx, org, now)
			return err
		})
		if err != nil {
			if ctx.Err() == nil {
				d.failed("gauges", org, err)
			}
			return
		}
	}
	d.m.groups.Set(float64(groups))
}

// PruneCounts are the rows one retention run deleted.
type PruneCounts = store.PruneDispatchCounts

// Prune is the dispatcher's retention run (#601 §4.7, #575 §4.4), run daily on every replica
// beside the partition maintenance, whether delivery is enabled or not; it needs no lease. With
// cut = now − (RepeatInterval + 24 h) — for a routed organisation the longest repeat of its routed
// version, at least 4 h — it deletes, per organisation, at most 10,000 consumed events older than 7
// days, at most 10,000 episodes of deleted groups, and at most 10,000 nflog rows shared between the
// rows of open lineages but the latest sent before cut and the dead lineages (closed, or latest
// row all_resolved, that row older than cut) with their rows; a dead lineage's latest row stays
// until the lineage goes. A consumed transition event is pruned only once the incident grouper read
// it (its cursor, #678 §4.4); one it has not read, consumed more than 14 days before the Postgres
// time, marks the grouper failed first (alerting_incident_grouper_pruned), and the prune then
// deletes past the cursor. Marks of silenced alerts and ended silences go once they are older than the organisation's alert history (ADR-0098). Each transaction is marked as this release's dispatcher. The counts are the rows
// actually deleted.
func (d *Dispatcher) Prune(ctx context.Context, now time.Time) (PruneCounts, error) {
	var total PruneCounts
	orgs, err := d.o.DB.AlertingOrgIDs(ctx)
	if err != nil {
		return total, fmt.Errorf("dispatch: prune: %w", err)
	}
	for _, org := range orgs {
		err := d.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			if err := tx.MarkDispatcher(ctx); err != nil {
				return err
			}
			// First, the grouper's cursor: waits for its visit in flight and holds its row.
			// The mark is Postgres time, never this replica's clock (code review r1 #3).
			var testNow *time.Time
			if d.o.TestDBNow != nil {
				v := d.o.TestDBNow()
				testNow = &v
			}
			marked, err := tx.MarkGrouperFailed(ctx, testNow, grouperHardCap)
			if err != nil {
				return err
			}
			if marked {
				d.log.Error("alerting_incident_grouper_pruned", "org", org.String(),
					"reason", "a transition event the incident grouper has not read is older than the hard cap", "hard_cap", grouperHardCap.String())
			}
			repeat := d.o.Timing.RepeatInterval
			if _, routed, ok, err := tx.DispatchState(ctx); err != nil {
				return err
			} else if ok && routed > 0 {
				c, err := policy.Load(ctx, tx, d.cache, org, routed)
				if err != nil {
					return err
				}
				repeat = max(c.MaxRepeat(), 4*time.Hour)
			}
			c, err := tx.PruneDispatch(ctx, now.Add(-keepEvents), now.Add(-(repeat + keepNflog)), d.pruneBatch)
			if err != nil {
				return err
			}
			total.Events += c.Events
			total.Nflog += c.Nflog
			total.Lineages += c.Lineages
			total.Episodes += c.Episodes
			// The incident routes' fallback records (#694), kept as long as the events.
			fb, err := tx.PruneRouteFallbacks(ctx, now.Add(-keepEvents))
			if err != nil {
				return err
			}
			total.RouteFallbacks += fb
			// The inhibition sources ended before the floor F, which no undecided or future
			// deadline reaches (#635 §4.1), and the rule routes of rules deleted more than 30 days
			// ago or of routes in neither the routed nor the head version unseen for 30 days (§4.3).
			floor, err := tx.SourcesFloor(ctx, now)
			if err != nil {
				return err
			}
			sources, err := tx.PruneInhibitSources(ctx, floor, d.pruneBatch)
			if err != nil {
				return err
			}
			total.Sources += sources
			keep, err := d.liveRouteIDs(ctx, tx, org)
			if err != nil {
				return err
			}
			rr, err := tx.PruneRuleRoutes(ctx, keep, now.Add(-keepRuleRoutes), d.pruneBatch)
			if err != nil {
				return err
			}
			total.RuleRoutes += rr
			// Settled pause spans are kept for 2 × RepeatInterval, and while a group of the rule is
			// still due before the span settled (#616).
			n, err := tx.PrunePauseSpans(ctx, 2*repeat)
			if err != nil {
				return err
			}
			total.PauseSpans += n
			// The rate logs not written for 24 hours and the digests no longer pending (#633).
			buckets, stale, err := tx.PruneDigests(ctx, now)
			if err != nil {
				return err
			}
			total.RateBuckets += buckets
			total.Digests += stale
			return nil
		})
		if err != nil {
			return total, fmt.Errorf("dispatch: prune: %w", err)
		}
		if err := d.pruneSilences(ctx, org, &total); err != nil {
			return total, fmt.Errorf("dispatch: prune: %w", err)
		}
	}
	return total, nil
}

// pruneSilences deletes the marks and the silences that are older than the organisation's alert history, a batch in each transaction, until none is left.
func (d *Dispatcher) pruneSilences(ctx context.Context, org core.OrgID, total *PruneCounts) error {
	for more := true; more; {
		err := d.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			marks, gone, err := tx.PruneSilences(ctx, d.pruneBatch, min(d.pruneBatch, pruneSilences))
			total.SilenceMarks += marks
			total.Silences += gone
			more = marks+gone > 0
			return err
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// liveRouteIDs are the node ids of the organisation's routed and head versions (#635 §4.3).
func (d *Dispatcher) liveRouteIDs(ctx context.Context, tx *store.OrgTx, org core.OrgID) ([]string, error) {
	routed, head, err := tx.OrgPolicyState(ctx)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, v := range []int64{routed, head} {
		c, err := policy.Load(ctx, tx, d.cache, org, v)
		if err != nil {
			return nil, err
		}
		out = append(out, c.NodeIDs()...)
	}
	return out, nil
}
