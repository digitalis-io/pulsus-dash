package linkstate

import (
	"context"
	"log/slog"
	"slices"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The sweeper's defaults (#579 §3.4).
const (
	// sweepBudget is the most boards a pass evaluates per organisation.
	sweepBudget = 500
	// sweepInterval is the time between passes.
	sweepInterval = 10 * time.Minute
	// sweepPage is the most stale boards one statement returns.
	sweepPage = 100
	// backoffBase and backoffMax bound a board's retry delay: base · 2^fails, at most max.
	backoffBase = 10 * time.Minute
	backoffMax  = 6 * time.Hour
	// sweepTxTimeout bounds one board's evaluation transaction.
	sweepTxTimeout = 30 * time.Second
)

// SweepOptions are a sweeper's options: Budget, the most boards one pass evaluates per
// organisation (0: 500); Interval, the time between passes (0: 10 min); Now, the clock (nil:
// time.Now).
type SweepOptions struct {
	Budget   int
	Interval time.Duration
	Now      func() time.Time
}

// boardKey is a board of an organisation.
type boardKey struct {
	org core.OrgID
	uid string
}

// backoff is a board whose last evaluation left a row unverified or failed: it is not evaluated
// before next.
type backoff struct {
	next  time.Time
	fails int
}

// Sweeper recomputes the link rows whose checked head is not their board's committed head (#579
// §3.4): rows the previous release wrote (no checked head), boards it saved or deleted (no
// recompute), and links to a board of a newer spec (unverified). Each pass walks each
// organisation's stale boards in uid order from a cursor that moves past every board returned,
// whatever its outcome, evaluates at most Budget of them, one transaction each (RecomputeBoard),
// and backs a board off when it stays unverified or fails, so no board starves the ones after it.
// Passes are idempotent across instances; a restart resets the cursors and backoffs. Its state is
// owned by the goroutine that runs it (Run or Pass, never both at once).
type Sweeper struct {
	db     *store.Db
	logger *slog.Logger
	budget int
	every  time.Duration
	now    func() time.Time
	cursor map[core.OrgID]string
	backed map[boardKey]backoff
	// beforeEval, when set, runs first in each evaluation's transaction; an error fails it (tests).
	beforeEval func(org core.OrgID, uid string) error
}

// NewSweeper returns a sweeper over db (the pulsus_app pool); a nil logger discards.
func NewSweeper(db *store.Db, logger *slog.Logger, o SweepOptions) *Sweeper {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	s := &Sweeper{db: db, logger: logger, budget: o.Budget, every: o.Interval, now: o.Now,
		cursor: map[core.OrgID]string{}, backed: map[boardKey]backoff{}}
	if s.budget <= 0 {
		s.budget = sweepBudget
	}
	if s.every <= 0 {
		s.every = sweepInterval
	}
	if s.now == nil {
		s.now = time.Now
	}
	return s
}

// Run runs a pass at once and then one every Interval until ctx ends. A pass's error is logged
// (SQLSTATE only) and the next pass runs on time. It is cancel-safe: a cancelled pass rolls back
// its open transaction and leaves every committed row computed.
func (s *Sweeper) Run(ctx context.Context) {
	t := time.NewTicker(s.every)
	defer t.Stop()
	for {
		if _, err := s.Pass(ctx); err != nil && ctx.Err() == nil {
			s.logger.WarnContext(ctx, "link sweep failed", "op", "link_sweep", "sqlstate", store.SQLState(err))
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// Pass runs one pass over every organisation with a live rule and returns how many boards it
// evaluated. A board's failed evaluation is logged and backed off, never the pass's error; a
// failure to list the organisations or a page is.
func (s *Sweeper) Pass(ctx context.Context) (int, error) {
	refs, err := s.db.RulesForEval(ctx)
	if err != nil {
		return 0, err
	}
	var orgs []core.OrgID
	for _, r := range refs {
		if !slices.Contains(orgs, r.Org) {
			orgs = append(orgs, r.Org)
		}
	}
	total := 0
	for _, org := range orgs {
		n, err := s.passOrg(ctx, org)
		total += n
		if err != nil {
			return total, err
		}
	}
	return total, nil
}

// passOrg is one organisation's pass from its cursor: pages of stale boards until a short page
// (the cursor wraps to "") or Budget evaluations.
func (s *Sweeper) passOrg(ctx context.Context, org core.OrgID) (int, error) {
	evaluated := 0
	for {
		var page []string
		err := s.db.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			var err error
			page, err = tx.StaleLinkBoards(ctx, s.cursor[org], sweepPage)
			return err
		})
		if err != nil {
			return evaluated, err
		}
		for _, uid := range page {
			if evaluated >= s.budget {
				return evaluated, nil
			}
			s.cursor[org] = uid
			key := boardKey{org: org, uid: uid}
			if b, ok := s.backed[key]; ok && b.next.After(s.now()) {
				continue
			}
			evaluated++
			s.evaluate(ctx, key)
		}
		if len(page) < sweepPage {
			s.cursor[org] = ""
			return evaluated, nil
		}
	}
}

// evaluate recomputes one board in its own transaction and records its backoff: a row left
// unverified or a failed transaction backs it off; success clears it.
func (s *Sweeper) evaluate(ctx context.Context, key boardKey) {
	unverified := 0
	tctx, cancel := context.WithTimeout(ctx, sweepTxTimeout)
	defer cancel()
	err := s.db.Tx(tctx, key.org, func(ctx context.Context, tx *store.OrgTx) error {
		if s.beforeEval != nil {
			if err := s.beforeEval(key.org, key.uid); err != nil {
				return err
			}
		}
		var err error
		unverified, err = recomputeBoard(ctx, tx, key.uid)
		return err
	})
	if err == nil && unverified == 0 {
		delete(s.backed, key)
		return
	}
	if err != nil && ctx.Err() == nil {
		s.logger.WarnContext(ctx, "link sweep: board failed", "op", "link_sweep", "org", key.org.String(), "board", key.uid,
			"sqlstate", store.SQLState(err))
	}
	b := s.backed[key]
	b.fails++
	delay := backoffMax
	if b.fails < 16 {
		delay = min(backoffBase<<b.fails, backoffMax)
	}
	b.next = s.now().Add(delay)
	s.backed[key] = b
}
