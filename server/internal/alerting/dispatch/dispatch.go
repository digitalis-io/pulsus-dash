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
	pruneBatch = 10000
	// defaultJobLifetime is a delivery job's lifetime when Options.JobLifetime is 0.
	defaultJobLifetime = 24 * time.Hour
)

// Timing are a route's group timings (T16 §4.8): the first deadline of a group is GroupWait
// after its first episode became visible, the next ones GroupInterval apart; an unchanged firing
// set is sent again after RepeatInterval.
type Timing struct{ GroupWait, GroupInterval, RepeatInterval time.Duration }

// DefaultTiming are the default route's timings (T16 §4.8): constants until routing (#575).
var DefaultTiming = Timing{10 * time.Second, 5 * time.Minute, 4 * time.Hour}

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
	// Budget bounds one pass (default 1.5 s).
	Budget     time.Duration
	Logger     *slog.Logger
	Registerer prometheus.Registerer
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
	hookCutAssigned                          // after a pass assigned an organisation's boundary B (outside a transaction)
	hookSwitchBeforeCommit                   // inside a switch transaction, after its writes
	hookSwitchCommitted                      // after a switch committed
)

// hooks are itest hooks; nil in production. An error from at inside a transaction rolls it back.
type hooks struct {
	at func(ctx context.Context, p hookPoint, reason string) error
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
	logger := o.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	m, err := newMetrics(o.Registerer)
	if err != nil {
		return nil, fmt.Errorf("dispatch: metrics: %w", err)
	}
	return &Dispatcher{o: o, log: logger, m: m, noReceiver: map[core.OrgID]time.Time{}, batch: map[core.OrgID]int{}, stalled: map[groupRef]bool{},
		stallCursor: map[core.OrgID][32]byte{}, stallTries: map[groupRef]int{},
		pruneBatch: pruneBatch}, nil
}

// writer is the term's fenced writer (*leader.Writer; the itests' own).
type writer interface {
	Fence() core.Fence
	Write(ctx context.Context, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error
}

// Work is the leader's dispatch pass (leader.WorkFunc): ingest, then flush, within the budget. A
// fenced or ended term is returned as it is and ends the term's state; every other failure is
// counted, logged and left for the next pass.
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
		if err := d.ingest(ctx, w, org, left); err != nil {
			if fatal(ctx, err) {
				return d.stop(err)
			}
			d.failed("ingest", org, err)
		}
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
	inBudget := func() bool { return time.Now().Before(flushEnd) }
	skip := make(map[core.OrgID][][32]byte, len(order))
	started := map[core.OrgID]bool{}    // the organisation's leading stalled turn was taken
	tail := map[core.OrgID]bool{}       // the organisation's trailing stalled retry was taken
	capped := map[core.OrgID][32]byte{} // a group the cap cut short in the leading turn
	cappedOK := map[core.OrgID]bool{}   // capped holds one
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
		return d.due(ctx, org, excl)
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
							return d.stop(err)
						}
						d.failed("due", org, err)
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
						return d.stop(err)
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
					return d.stop(err)
				}
				d.failed("due", org, err)
				continue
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
					return d.stop(err)
				}
			}
		}
	}
	d.refreshGauges(ctx, orgs)
	return nil
}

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
	d.m.groups.Set(0)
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

// due reads the organisation's due groups, except those already handled in this pass.
func (d *Dispatcher) due(ctx context.Context, org core.OrgID, skip [][32]byte) ([][32]byte, error) {
	now := d.o.Clock()
	var out [][32]byte
	err := d.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		out, err = tx.DueNotifyGroups(ctx, now, dueBatch, skip)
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
			return nil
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

// Prune is the dispatcher's retention run (#601 §4.7), run daily on every replica beside the
// partition maintenance, whether delivery is enabled or not; it needs no lease. With cut = now −
// (RepeatInterval + 24 h) it deletes, per organisation, at most 10,000 consumed events older than
// 7 days, at most 10,000 episodes of deleted groups, and at most 10,000 nflog rows shared between
// the rows of open lineages but the latest sent before cut and the dead lineages (closed, or
// latest row all_resolved, that row older than cut) with their rows; a dead lineage's latest row
// stays until the lineage goes. The counts are the rows actually deleted.
func (d *Dispatcher) Prune(ctx context.Context, now time.Time) (PruneCounts, error) {
	var total PruneCounts
	orgs, err := d.o.DB.AlertingOrgIDs(ctx)
	if err != nil {
		return total, fmt.Errorf("dispatch: prune: %w", err)
	}
	cut := now.Add(-(d.o.Timing.RepeatInterval + keepNflog))
	for _, org := range orgs {
		err := d.o.DB.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			c, err := tx.PruneDispatch(ctx, now.Add(-keepEvents), cut, d.pruneBatch)
			if err != nil {
				return err
			}
			total.Events += c.Events
			total.Nflog += c.Nflog
			total.Lineages += c.Lineages
			total.Episodes += c.Episodes
			// Settled pause spans are kept for 2 × RepeatInterval, and while a group of the rule is
			// still due before the span settled (#616).
			n, err := tx.PrunePauseSpans(ctx, 2*d.o.Timing.RepeatInterval)
			if err != nil {
				return err
			}
			total.PauseSpans += n
			return nil
		})
		if err != nil {
			return total, fmt.Errorf("dispatch: prune: %w", err)
		}
	}
	return total, nil
}
