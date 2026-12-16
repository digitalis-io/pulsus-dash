package incidents

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

const (
	// defaultBatch is the events read per organisation visit: the adaptive batch's start and cap.
	defaultBatch = 1000
	// minBatch is the adaptive batch's floor (#737).
	minBatch = 16
	// growAfter is the visits committed in a row after which the batch doubles.
	growAfter = 3
	// visitBudget bounds one organisation visit (the fenced transaction's own budget); the pass
	// waits for it at most visitBudget + visitGrace, then leaves it behind (#737).
	visitBudget = 2 * time.Second
	visitGrace  = 100 * time.Millisecond
	// defaultBudget stops starting organisation visits within a pass.
	defaultBudget = 300 * time.Millisecond
	// orgsEvery is how long the organisation list is cached.
	orgsEvery = 10 * time.Second
	// idleEvery is how often an organisation whose last visit read nothing and held nothing is
	// visited.
	idleEvery = 5 * time.Second
	// maxTitle is the longest incident title (incidents.title).
	maxTitle = 200
	// n1Stale is how long the grouper may go unvisited before a previous release's prune (7-day
	// keep, cursor not honoured) may have deleted events it never read: the keep minus a day of
	// margin (code review r1 #4, r3).
	n1Stale = 6 * 24 * time.Hour
)

// openOnly is the LoadIncidents bound that loads the open incidents only.
var openOnly = time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC)

// ProgressFunc is the evaluator's published progress of an organisation in the term token
// (#694 §3.3): its frontier and whether the evaluator's last pass committed transition events of
// it; ok is false when none is published for the term.
type ProgressFunc func(org core.OrgID, token int64) (frontier time.Time, wrote, ok bool)

// Options are the grouper's dependencies. Clock is the lease's Postgres clock; Topology nil is
// SameEntity for every organisation; NewID nil is uuid.New; Batch 0 is 1000 events (the adaptive
// batch's start and cap); Budget 0 is 300 ms; a nil Logger discards; a nil Registerer keeps the
// metrics unregistered.
type Options struct {
	DB         *store.Db
	Clock      func() time.Time
	Topology   TopologyFunc
	NewID      func() uuid.UUID
	Batch      int
	Budget     time.Duration
	Logger     *slog.Logger
	Registerer prometheus.Registerer
	// Progress is the evaluator's progress (#694); nil: no frontier.
	Progress ProgressFunc
	// TestDBNow, tests only (nil in production), replaces the Postgres now() the recovery and the
	// N-1 check read in their transaction: the SQL takes it as an explicit parameter.
	TestDBNow func() time.Time
	// OnCommit is called after each committed organisation visit with the pass's writer and the
	// incidents the visit changed that are open and not merged (#706: stage 1's trigger); nil
	// calls nothing.
	OnCommit func(w Writer, org core.OrgID, incidents []uuid.UUID)
	// TestFoldCost, tests only (nil in production), runs before each fold with the number of
	// events folded; an error fails the visit.
	TestFoldCost func(ctx context.Context, events int) error
}

// Writer is a fenced writer of one term (leader.Writer).
type Writer interface {
	Fence() core.Fence
	Write(ctx context.Context, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error
}

// Grouper is the leader's grouping step (§4.1): per organisation, in one fenced transaction, it
// reads the transition events after its cursor, settles them against its watermark, folds the due
// ones into the incidents, and writes the incidents, the held events, the cursor and the
// watermark.
type Grouper struct {
	o        Options
	log      *slog.Logger
	opened   prometheus.Counter
	failed   *prometheus.CounterVec
	topoDown prometheus.Counter
	obsolete prometheus.Counter

	mu     sync.Mutex
	orgs   []core.OrgID
	orgsAt time.Time
	next   int
	idle   map[core.OrgID]time.Time
	// batch and streak are each organisation's adaptive batch and its commits in a row (#737).
	batch  map[core.OrgID]int
	streak map[core.OrgID]int

	// running are the visits a pass left behind (overran), one per organisation; its own lock,
	// never held across a visit.
	runMu   sync.Mutex
	running map[core.OrgID]*visitRun
}

// visitRun is a visit in its goroutine: res receives its outcome, done closes when it exits.
type visitRun struct {
	res  chan visitResult
	done chan struct{}
}

// visitResult is a visit's outcome under the token it ran with.
type visitResult struct {
	v     visit
	err   error
	token int64
}

// New returns a grouper with its metrics registered on o.Registerer.
func New(o Options) (*Grouper, error) {
	if o.DB == nil || o.Clock == nil {
		return nil, errors.New("incidents: the grouper needs a database and a clock")
	}
	if o.NewID == nil {
		o.NewID = uuid.New
	}
	if o.Batch <= 0 {
		o.Batch = defaultBatch
	}
	if o.Budget <= 0 {
		o.Budget = defaultBudget
	}
	g := &Grouper{o: o, log: o.Logger, idle: map[core.OrgID]time.Time{}, batch: map[core.OrgID]int{}, streak: map[core.OrgID]int{},
		running: map[core.OrgID]*visitRun{},
		opened: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_incidents_opened_total",
			Help: "Incidents the grouper opened."}),
		failed: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_incident_grouper_failed_total",
			Help: "Grouper failures: decode (an event body or an origin result skipped), tx (an organisation visit rolled back) and overrun (a visit left behind past its deadline, or an organisation skipped while it runs)."}, []string{"reason"}),
		topoDown: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_incident_topology_unavailable_total",
			Help: "Grouper visits whose organisation topology failed: they scored hops as SameEntity (#693)."}),
		obsolete: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_incident_origin_obsolete_total",
			Help: "Stage-1 origin results discarded at fold because their origin episode was no longer live (#706, ADR-0082)."}),
	}
	if g.log == nil {
		g.log = slog.New(slog.DiscardHandler)
	}
	g.failed.WithLabelValues("decode")
	g.failed.WithLabelValues("tx")
	g.failed.WithLabelValues("overrun")
	if o.Registerer != nil {
		for _, c := range []prometheus.Collector{g.opened, g.failed, g.topoDown, g.obsolete} {
			if err := o.Registerer.Register(c); err != nil {
				return nil, fmt.Errorf("incidents metrics: %w", err)
			}
		}
	}
	return g, nil
}

// Work is the leader's grouping pass (leader.WorkFunc).
func (g *Grouper) Work(ctx context.Context, w *leader.Writer) error { return g.Pass(ctx, w) }

// visit is what one organisation visit did.
type visit struct {
	read, held, decode, opened, stamped, merged, obsolete int
	// more marks a full origin results read: rows may be left behind, so the organisation is not
	// idle (code review r1 #2).
	more bool
	// touched is the incidents the visit changed that are open and not merged after it, in state
	// order (#706: OnCommit).
	touched []uuid.UUID
}

// Pass is one grouping pass through w: the organisations the evaluator's last pass wrote first
// (#694 §4.1; they skip the idle rule), then the others round-robin, no new one started after the
// budget. Each visit runs in its own goroutine under its 2 s deadline, and the pass waits for it at
// most 2.1 s (#737): one that overruns is left behind, its organisation's batch halved, and passes
// skip that organisation until it returns. A fenced or ended term, or a cancelled pass, is
// returned; any other failure of an organisation is counted, logged and left for the next pass.
func (g *Grouper) Pass(ctx context.Context, w Writer) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	token := w.Fence().Token
	g.drainLate(w, token)
	orgs, err := g.orgIDs(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		g.failed.WithLabelValues("tx").Inc()
		g.log.Warn("alerting_incident_grouper_failed", "stage", "orgs", "error", err.Error())
		return nil
	}
	start := time.Now()
	n := len(orgs)
	written := map[core.OrgID]bool{}
	order := make([]core.OrgID, 0, n)
	var rest []core.OrgID
	for i := range n {
		org := orgs[(g.next+i)%n]
		if g.o.Progress != nil {
			if _, wrote, ok := g.o.Progress(org, token); ok && wrote {
				written[org] = true
				order = append(order, org)
				continue
			}
		}
		rest = append(rest, org)
	}
	order = append(order, rest...)
	for i, org := range order {
		if i > 0 && time.Since(start) >= g.o.Budget {
			// The next pass starts the round-robin at the first organisation not visited.
			for k := i; k < len(order); k++ {
				if !written[order[k]] {
					g.next = slices.Index(orgs, order[k])
					break
				}
			}
			return nil
		}
		if g.isRunning(org) {
			// Its overrun visit still runs: one visit per organisation at a time.
			g.failed.WithLabelValues("overrun").Inc()
			continue
		}
		if at, ok := g.idle[org]; ok && !written[org] && g.o.Clock().Sub(at) < idleEvery {
			continue
		}
		r, err := g.start(ctx, w, org)
		if err != nil {
			return err
		}
		if r == nil {
			continue // overran: left behind
		}
		if err := g.outcome(ctx, w, org, *r); err != nil {
			return err
		}
	}
	if n > 0 {
		g.next = (g.next + 1) % n
	}
	return nil
}

// start runs org's visit in its own goroutine under visitBudget and waits for it at most
// visitBudget + visitGrace. It returns the outcome; nil when the visit overran (it is left behind,
// the batch halved); the pass's error when ctx ended first (the visit, whose context derives from
// ctx, ends soon after and is drained by a later pass).
func (g *Grouper) start(ctx context.Context, w Writer, org core.OrgID) (*visitResult, error) {
	batch := g.batchOf(org)
	fence := w.Fence()
	run := &visitRun{res: make(chan visitResult, 1), done: make(chan struct{})}
	g.runMu.Lock()
	g.running[org] = run
	g.runMu.Unlock()
	go func() {
		defer close(run.done)
		vctx, cancel := context.WithTimeout(ctx, visitBudget)
		defer cancel()
		var v visit
		err := w.Write(vctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			var err error
			if v, err = g.visit(ctx, tx, fence, batch); err != nil {
				return err
			}
			// Never commit late: a visit whose deadline passed rolls back.
			return ctx.Err()
		})
		run.res <- visitResult{v: v, err: err, token: fence.Token}
	}()
	timer := time.NewTimer(visitBudget + visitGrace)
	defer timer.Stop()
	select {
	case r := <-run.res:
		<-run.done
		g.runMu.Lock()
		delete(g.running, org)
		g.runMu.Unlock()
		return &r, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timer.C:
		g.shrink(org)
		g.failed.WithLabelValues("overrun").Inc()
		g.log.Warn("alerting_incident_grouper_overrun", "org", org.String(), "waited", (visitBudget + visitGrace).String(),
			"batch", g.batchOf(org))
		return nil, nil
	}
}

// outcome applies a visit's outcome: a commit's counts, idle state and OnCommit, and the adaptive
// batch. A fenced or ended term, or a cancelled pass, is returned.
func (g *Grouper) outcome(ctx context.Context, w Writer, org core.OrgID, r visitResult) error {
	err := r.err
	switch {
	case err == nil:
	case errors.Is(err, core.ErrFenced), errors.Is(err, leader.ErrNotLeader):
		return err
	case ctx.Err() != nil:
		return ctx.Err()
	default:
		g.failed.WithLabelValues("tx").Inc()
		g.log.Warn("alerting_incident_grouper_failed", "stage", "visit", "org", org.String(), "batch", g.batchOf(org), "error", err.Error())
		if timedOut(err) {
			g.shrink(org)
		}
		return nil
	}
	g.applied(w, org, r.v)
	if g.streak[org]++; g.streak[org] >= growAfter {
		g.batch[org] = min(2*g.batchOf(org), g.o.Batch)
		g.streak[org] = 0
	}
	return nil
}

// applied records a committed visit: its counts, the organisation's idle state and OnCommit.
func (g *Grouper) applied(w Writer, org core.OrgID, v visit) {
	g.failed.WithLabelValues("decode").Add(float64(v.decode))
	g.opened.Add(float64(v.opened))
	g.obsolete.Add(float64(v.obsolete))
	if g.o.OnCommit != nil && len(v.touched) > 0 {
		g.o.OnCommit(w, org, v.touched)
	}
	if v.read == 0 && v.held == 0 && !v.more {
		g.idle[org] = g.o.Clock()
	} else {
		delete(g.idle, org)
	}
	if v.read > 0 || v.opened > 0 || v.merged > 0 {
		g.log.Debug("alerting_incident_grouper_visit", "org", org.String(), "read", v.read, "held", v.held, "opened", v.opened,
			"stamped", v.stamped, "merged", v.merged)
	}
}

// drainLate takes the visits left behind that have returned: a commit under the current token is
// applied (counts, idle state, OnCommit); any other outcome is discarded.
func (g *Grouper) drainLate(w Writer, token int64) {
	g.runMu.Lock()
	defer g.runMu.Unlock()
	for org, run := range g.running {
		select {
		case <-run.done:
		default:
			continue
		}
		delete(g.running, org)
		if r := <-run.res; r.err == nil && r.token == token {
			g.applied(w, org, r.v)
		}
	}
}

// isRunning reports whether org's visit left behind still runs.
func (g *Grouper) isRunning(org core.OrgID) bool {
	g.runMu.Lock()
	defer g.runMu.Unlock()
	_, ok := g.running[org]
	return ok
}

// batchOf is org's current visit batch (Options.Batch until it adapts).
func (g *Grouper) batchOf(org core.OrgID) int {
	if b, ok := g.batch[org]; ok {
		return b
	}
	return g.o.Batch
}

// shrink halves org's batch (not below minBatch) and resets its streak.
func (g *Grouper) shrink(org core.OrgID) {
	g.batch[org] = max(g.batchOf(org)/2, minBatch)
	g.streak[org] = 0
}

// timedOut reports a visit that ran out of time: its deadline, or a Postgres statement timeout
// (SQLSTATE 57014).
func timedOut(err error) bool {
	return errors.Is(err, context.DeadlineExceeded) || store.SQLState(err) == "57014"
}

// orgIDs is the organisation list, cached for orgsEvery.
func (g *Grouper) orgIDs(ctx context.Context) ([]core.OrgID, error) {
	if g.orgs != nil && time.Since(g.orgsAt) < orgsEvery {
		return g.orgs, nil
	}
	orgs, err := g.o.DB.AlertingOrgIDs(ctx)
	if err != nil {
		return nil, err
	}
	g.orgs, g.orgsAt = orgs, time.Now()
	if g.next >= len(orgs) {
		g.next = 0
	}
	return orgs, nil
}

// eventBody is the evaluator's outbox body v1, the fields the grouper reads.
type eventBody struct {
	To       string            `json:"to"`
	T        string            `json:"t"`
	Severity string            `json:"severity"`
	Labels   map[string]string `json:"labels"`
	Actor    json.RawMessage   `json:"actor"`
}

// errIgnored is an event the grouper does not fold (a human event, or a state it ignores).
var errIgnored = errors.New("ignored")

// parse reads one outbox event: errIgnored for a human event (actor set) or an ignored state,
// another error for an undecodable body.
func parse(id int64, rule uuid.UUID, hash [8]byte, raw []byte) (Event, error) {
	var b eventBody
	if err := json.Unmarshal(raw, &b); err != nil {
		return Event{}, fmt.Errorf("event %d body: %w", id, err)
	}
	if len(b.Actor) > 0 && string(b.Actor) != "null" {
		return Event{}, errIgnored
	}
	at, err := time.Parse(time.RFC3339Nano, b.T)
	if err != nil {
		return Event{}, fmt.Errorf("event %d time: %w", id, err)
	}
	if !validSeverity(b.Severity) {
		return Event{}, fmt.Errorf("event %d severity %q", id, b.Severity)
	}
	k, ok := Classify(b.To, b.Severity)
	if !ok {
		return Event{}, errIgnored
	}
	return Event{ID: id, Kind: k, Member: Member{Rule: rule, Hash: hash}, Severity: b.Severity, Entity: b.Labels["entity_id"], At: at.UTC()}, nil
}

func validSeverity(s string) bool { return s == "SEV1" || s == "SEV2" || s == "SEV3" || s == "SEV4" }

// visit is one organisation's grouping in the fenced transaction tx, reading at most batch events
// and origin results. It runs in its own goroutine (Pass): it touches no grouper state but its
// metrics.
func (g *Grouper) visit(ctx context.Context, tx *store.OrgTx, fence core.Fence, batch int) (visit, error) {
	var v visit
	st, err := tx.GrouperState(ctx)
	if err != nil {
		return v, err
	}
	now := g.o.Clock()
	if st.FailedAt != nil {
		return g.recover(ctx, tx, fence, st)
	}
	if lost, err := g.prunedUnread(ctx, tx, st); err != nil {
		return v, err
	} else if lost != nil {
		g.log.Error("alerting_incident_grouper_pruned", "org", tx.OrgID().String(), "reason",
			"the grouper did not run for more than 6 days: a previous release's prune may have deleted events it never read", "after_id", st.AfterID)
		st.FailedAt = lost
		return g.recover(ctx, tx, fence, st)
	}
	rows, err := tx.GroupEvents(ctx, st.AfterID, batch)
	if err != nil {
		return v, err
	}
	v.read = len(rows)
	after, cursorAt := st.AfterID, st.CursorAt
	fresh := make([]Event, 0, len(rows))
	bodies := map[int64]store.GroupEvent{}
	for _, r := range rows {
		after = max(after, r.ID)
		e, err := parse(r.ID, r.Rule, r.LabelsHash, r.Body)
		switch {
		case errors.Is(err, errIgnored):
			continue
		case err != nil:
			v.decode++
			g.log.Warn("alerting_incident_grouper_decode", "org", tx.OrgID().String(), "event", r.ID, "error", err.Error())
			continue
		}
		fresh = append(fresh, e)
		bodies[r.ID] = r
		at := e.At
		cursorAt = &at
	}
	held, err := tx.LoadPending(ctx)
	if err != nil {
		return v, err
	}
	pending := make([]Event, 0, len(held))
	var drop []int64
	for _, r := range held {
		e, err := parse(r.ID, r.Rule, r.LabelsHash, r.Body)
		if err != nil {
			drop = append(drop, r.ID)
			continue
		}
		pending = append(pending, e)
	}
	analyses, onsets, bad, more, err := g.originEvents(ctx, tx, st, batch)
	if err != nil {
		return v, err
	}
	v.more = more
	v.decode += bad
	pending = append(pending, analyses...)
	var w, f, fnew time.Time
	if st.Watermark != nil {
		w = *st.Watermark
	}
	if st.Frontier != nil {
		f = *st.Frontier
	}
	if g.o.Progress != nil {
		if pf, _, ok := g.o.Progress(tx.OrgID(), fence.Token); ok {
			fnew = pf
		}
	}
	late, due, keep, w2, f2 := Settle(w, f, pending, fresh, len(rows) == batch, now, fnew)
	// The held rows: the due ones go; the newly kept ones are written. A stage-1 result (Analysis,
	// its own id space) stays in its table until it is folded.
	wasHeld := make(map[int64]bool, len(held))
	for _, r := range held {
		wasHeld[r.ID] = true
	}
	var folded []int64
	for _, e := range due {
		switch {
		case e.Kind == Analysis:
			folded = append(folded, e.ID)
		case wasHeld[e.ID]:
			drop = append(drop, e.ID)
		}
	}
	// A due result whose origin episode is no longer live is discarded (ADR-0082 decision A): it is
	// deleted with the folded ones and never applied.
	if due, v.obsolete, err = g.dropObsolete(ctx, tx, due, onsets); err != nil {
		return v, err
	}
	var hold []store.PendingEvent
	for _, e := range keep {
		if e.Kind != Analysis && !wasHeld[e.ID] {
			r := bodies[e.ID]
			hold = append(hold, store.PendingEvent{ID: e.ID, At: e.At, Rule: r.Rule, LabelsHash: r.LabelsHash, Body: r.Body})
		}
	}
	v.held = len(keep)
	if err := tx.DeletePending(ctx, drop); err != nil {
		return v, err
	}
	if err := tx.InsertPending(ctx, hold); err != nil {
		return v, err
	}
	// Deletions in event time, then the fold: the late events, then the due ones and the Deletes.
	rules := map[uuid.UUID]bool{}
	for _, e := range late {
		rules[e.Member.Rule] = true
	}
	for _, e := range due {
		if e.Kind != Analysis {
			rules[e.Member.Rule] = true
		}
	}
	ids := make([]uuid.UUID, 0, len(rules))
	for r := range rules {
		ids = append(ids, r)
	}
	dels, err := tx.RuleDeletions(ctx, ids)
	if err != nil {
		return v, err
	}
	late = dropDeleted(late, dels)
	evs := ApplyDeletions(due, dels, w2, f2)
	SortEvents(evs)
	if len(late)+len(evs) > 0 {
		since := openOnly
		if len(evs) > 0 {
			since = evs[0].At.Add(-activityWindow)
		}
		all := append(late, evs...)
		if v.opened, v.stamped, v.merged, v.touched, err = g.fold(ctx, tx, all, since, g.hops(ctx, tx.OrgID())); err != nil {
			return v, err
		}
	}
	if err := tx.DeleteOriginResults(ctx, folded); err != nil {
		return v, err
	}
	return v, tx.SetGrouperState(ctx, store.GrouperWrite{AfterID: after, CursorAt: cursorAt, Watermark: timePtr(w2), Frontier: timePtr(f2),
		GapUntil: st.GapUntil}, fence.Token)
}

// timePtr is &t, nil for the zero time.
func timePtr(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

// dbNow is the transaction's Postgres time (TestDBNow in tests).
func (g *Grouper) dbNow(ctx context.Context, tx *store.OrgTx) (time.Time, error) {
	var test *time.Time
	if g.o.TestDBNow != nil {
		v := g.o.TestDBNow()
		test = &v
	}
	return tx.DBNow(ctx, test)
}

// prunedUnread is the N-1 check (code review r1 #4, r3): every visit of a running grouper writes
// updated_at (empty and idle ones included), so a last visit more than n1Stale ago (Postgres time)
// means this release's grouper did not run for that long, the time a previous release's prune
// (7-day keep, cursor not honoured) needs to delete events it never read. The check is time-
// independent and conservative: whatever the cursor and the event times say, the grouper is then
// marked failed and recovers. It returns the Postgres time to mark it failed at, nil otherwise.
func (g *Grouper) prunedUnread(ctx context.Context, tx *store.OrgTx, st store.GrouperState) (*time.Time, error) {
	if st.UpdatedAt.IsZero() {
		return nil, nil
	}
	now, err := g.dbNow(ctx, tx)
	if err != nil {
		return nil, err
	}
	if now.Sub(st.UpdatedAt) < n1Stale {
		return nil, nil
	}
	return &now, nil
}

// fold loads the incidents a fold of evs may touch (open, or resolved at or after since), names
// the Enters by their rules, folds with hops (nil: SameEntity over the indexed candidates), numbers
// the new incidents in state order in one statement (#737) and writes
// every changed row in the merge order (#693 §4.3: the incidents, the members, then the incidents
// merged and the repoints), then the stamps of the folded state transitions and the instances'
// incidents (#694 §4.2): each changed member's instance names the incident it is active in; one
// that left names none, where it still names the one it left. It returns the incidents opened, the
// stamps, the merges and the changed incidents open and not merged after it (state order).
func (g *Grouper) fold(ctx context.Context, tx *store.OrgTx, evs []Event, since time.Time, hops Hops) (int, int, int, []uuid.UUID, error) {
	var enterRules []uuid.UUID
	seen := map[uuid.UUID]bool{}
	for _, e := range evs {
		if e.Kind == Enter && e.Title == "" && !seen[e.Member.Rule] {
			seen[e.Member.Rule] = true
			enterRules = append(enterRules, e.Member.Rule)
		}
	}
	meta, err := tx.RuleMeta(ctx, enterRules)
	if err != nil {
		return 0, 0, 0, nil, err
	}
	for i := range evs {
		e := &evs[i]
		if e.Kind != Enter || e.Title != "" {
			continue
		}
		m := meta[e.Member.Rule]
		e.Title, e.OwnerTeam = title(m.Title, e.Member.Rule), m.OwnerTeam
	}
	incs, members, err := tx.LoadIncidents(ctx, since)
	if err != nil {
		return 0, 0, 0, nil, err
	}
	s := stateOf(incs, members)
	// An open incident's origin whose episode is no longer live scores no origin term (#706 code
	// review r1 #1); its clear follows from stage 1.
	for _, c := range s.Incidents {
		if o := c.Origin; c.Status == Open && o != nil && !o.Onset.IsZero() && o.Entity != "" {
			live, err := tx.OriginEpisodeLive(ctx, o.Entity, o.Onset)
			if err != nil {
				return 0, 0, 0, nil, err
			}
			o.Ended = !live
		}
	}
	if g.o.TestFoldCost != nil {
		if err := g.o.TestFoldCost(ctx, len(evs)); err != nil {
			return 0, 0, 0, nil, err
		}
	}
	stamps, err := FoldCtx(ctx, s, evs, hops, g.o.NewID)
	if err != nil {
		return 0, 0, 0, nil, err
	}
	var fresh []*Incident
	for _, c := range s.Incidents {
		if c.Number == 0 {
			fresh = append(fresh, c)
		}
	}
	opened := len(fresh)
	if opened > 0 {
		first, err := tx.TakeIncidentNumbers(ctx, opened)
		if err != nil {
			return 0, 0, 0, nil, err
		}
		for i, c := range fresh {
			c.Number = first + int64(i)
		}
	}
	rows, mrows, merged := dirtyRows(s)
	// Steps 1 and 2 (#693 §4.3): the incidents (merges cleared) and the members.
	if err := tx.UpsertIncidents(ctx, rows, mrows, nil); err != nil {
		return 0, 0, 0, nil, err
	}
	// A reopen clears the incident's ack (#695 §4.4), also when its leave and its re-entry were
	// folded in this one visit (the upsert's CASE sees only a stored resolve), and when the
	// incident resolved again later in the visit. It runs before step 3, so an incident reopened
	// and merged in this fold loses its ack before the guard freezes it (code review r2 #2).
	var reopened []uuid.UUID
	for _, c := range s.Incidents {
		if c.reopened {
			reopened = append(reopened, c.ID)
		}
	}
	if err := tx.ClearIncidentAcks(ctx, reopened); err != nil {
		return 0, 0, 0, nil, err
	}
	// Step 3: the incidents merged in this fold, then the repoints.
	if err := tx.UpsertIncidents(ctx, nil, nil, merged); err != nil {
		return 0, 0, 0, nil, err
	}
	for _, p := range s.Repoints {
		if err := tx.RepointMerged(ctx, p.From, p.Into); err != nil {
			return 0, 0, 0, nil, err
		}
	}
	ts := make([]store.TransitionStamp, 0, len(stamps))
	for _, st := range stamps {
		ts = append(ts, store.TransitionStamp{Rule: st.Member.Rule, LabelsHash: st.Member.Hash, At: st.At, Incident: st.Incident})
	}
	if err := tx.StampTransitions(ctx, ts); err != nil {
		return 0, 0, 0, nil, err
	}
	clearing, setting := instanceIncidents(s)
	if err := tx.ClearInstanceIncidents(ctx, clearing); err != nil {
		return 0, 0, 0, nil, err
	}
	var touched []uuid.UUID
	for _, c := range s.Incidents {
		if c.Dirty && c.Status == Open && c.MergedInto == nil {
			touched = append(touched, c.ID)
		}
	}
	return opened, len(ts), len(merged), touched, tx.SetInstanceIncidents(ctx, setting)
}

// instanceIncidents is the instance mapping of the changed members of s, in (rule, hash) order: the
// incidents to clear (a member left it) and to set (a member is active in it).
func instanceIncidents(s *State) (clearing, setting []store.InstanceIncident) {
	for _, c := range s.Incidents {
		for m, ms := range c.Members {
			if !ms.Dirty {
				continue
			}
			x := store.InstanceIncident{Rule: m.Rule, LabelsHash: m.Hash, Incident: c.ID}
			if ms.Active {
				setting = append(setting, x)
			} else {
				clearing = append(clearing, x)
			}
		}
	}
	order := func(a, b store.InstanceIncident) int {
		if c := bytes.Compare(a.Rule[:], b.Rule[:]); c != 0 {
			return c
		}
		if c := bytes.Compare(a.LabelsHash[:], b.LabelsHash[:]); c != 0 {
			return c
		}
		return bytes.Compare(a.Incident[:], b.Incident[:])
	}
	slices.SortFunc(clearing, order)
	slices.SortFunc(setting, order)
	return clearing, setting
}

// title is a rule's title as an incident title: at most 200 characters, the rule id when empty.
func title(t string, rule uuid.UUID) string {
	if t == "" {
		return rule.String()
	}
	if utf8.RuneCountInString(t) <= maxTitle {
		return t
	}
	r := []rune(t)
	return string(r[:maxTitle])
}

// stateOf builds the fold state from loaded rows (in number order).
func stateOf(incs []store.IncidentRow, members []store.IncidentMemberRow) *State {
	s := &State{Incidents: make([]*Incident, 0, len(incs))}
	byID := make(map[uuid.UUID]*Incident, len(incs))
	for _, r := range incs {
		c := &Incident{ID: r.ID, Number: r.Number, Title: r.Title, Severity: r.Severity, Status: Open, OwnerTeam: r.OwnerTeam,
			OpenedAt: r.OpenedAt, LastOnsetAt: r.LastOnsetAt, LastActivityAt: r.LastActivityAt, ResolvedAt: r.ResolvedAt,
			HumanResolved: r.HumanResolved, MergedInto: r.MergedInto, Members: map[Member]*MemberState{}}
		if o := r.Origin; o != nil {
			c.Origin = &Origin{Unit: o.Unit, Entity: o.Entity, Explained: o.Explained, At: o.At}
			c.Origin.Onset, _ = UnitOnset(o.Unit)
		}
		if r.Status == store.IncidentResolved {
			c.Status = Resolved
		}
		s.Incidents = append(s.Incidents, c)
		byID[r.ID] = c
	}
	for _, m := range members {
		c, ok := byID[m.Incident]
		if !ok {
			continue
		}
		c.Members[Member{Rule: m.Rule, Hash: m.LabelsHash}] = &MemberState{Entity: m.Entity, JoinedAt: m.JoinedAt, LastEnterAt: m.LastEnterAt,
			Active: m.Active, LeftAt: m.LeftAt, Sticky: m.Sticky, Role: roleFromStore(m.Role)}
	}
	return s
}

// dirtyRows is the changed incidents and members of s as rows, in the write order of #693 §4.3:
// rows holds every changed incident, the ones this fold merged with their merge cleared (a new one
// is its members' foreign key, and the guard freezes a merged incident's members); merged holds the
// ones this fold merged, written after the members.
func dirtyRows(s *State) (rows []store.IncidentRow, mrows []store.IncidentMemberRow, merged []store.IncidentRow) {
	for _, c := range s.Incidents {
		if c.Dirty {
			st := store.IncidentOpen
			if c.Status == Resolved {
				st = store.IncidentResolved
			}
			row := store.IncidentRow{ID: c.ID, Number: c.Number, Title: c.Title, Severity: c.Severity, Status: st, OwnerTeam: c.OwnerTeam,
				OpenedAt: c.OpenedAt, LastOnsetAt: c.LastOnsetAt, LastActivityAt: c.LastActivityAt, ResolvedAt: c.ResolvedAt, MergedInto: c.MergedInto}
			if o := c.Origin; o != nil {
				row.Origin = &store.IncidentOrigin{Unit: o.Unit, Entity: o.Entity, Explained: o.Explained, At: o.At}
			}
			if c.merged {
				merged = append(merged, row)
				row.MergedInto = nil
			}
			rows = append(rows, row)
		}
		for m, ms := range c.Members {
			if ms.Dirty {
				mrows = append(mrows, store.IncidentMemberRow{Incident: c.ID, Rule: m.Rule, LabelsHash: m.Hash, Entity: ms.Entity, JoinedAt: ms.JoinedAt,
					LastEnterAt: ms.LastEnterAt, Active: ms.Active, LeftAt: ms.LeftAt, Role: roleToStore(ms.Role)})
			}
		}
	}
	return rows, mrows, merged
}

// roleToStore and roleFromStore map a member's role to and from incident_alerts.role.
func roleToStore(r Role) store.MemberRole {
	switch r {
	case RoleOrigin:
		return store.RoleOrigin
	case RoleVictim:
		return store.RoleVictim
	}
	return store.RoleNone
}

func roleFromStore(r store.MemberRole) Role {
	switch r {
	case store.RoleOrigin:
		return RoleOrigin
	case store.RoleVictim:
		return RoleVictim
	}
	return RoleNone
}

// hops is the organisation's topology for this visit: nil (SameEntity over the indexed
// candidates, #737) without one, or when it fails (counted and logged; the visit goes on).
func (g *Grouper) hops(ctx context.Context, org core.OrgID) Hops {
	if g.o.Topology == nil {
		return nil
	}
	h, err := g.o.Topology(ctx, org)
	if err != nil || h == nil {
		g.topoDown.Inc()
		msg := "no hops"
		if err != nil {
			msg = err.Error()
		}
		g.log.Warn("alerting_incident_topology_unavailable", "org", org.String(), "error", msg)
		return nil
	}
	return h
}

// originEvents reads the organisation's stage-1 results (at most the visit's batch, 1000 at most,
// ADR-0081) as
// Analysis events: an unstamped one is stamped now at StampAt over the committed watermark and
// frontier, so it is never settled under the bounds already committed (never late). An invalid one
// is deleted and counted (bad). onsets holds the origin episode's start of each result that names
// one (#706: checked at fold). more reports a full read: rows may remain for the next visit.
func (g *Grouper) originEvents(ctx context.Context, tx *store.OrgTx, st store.GrouperState, batch int) (evs []Event, onsets map[int64]time.Time,
	bad int, more bool, err error) {
	rs, err := tx.OriginResults(ctx, batch)
	if err != nil {
		return nil, nil, 0, false, err
	}
	onsets = map[int64]time.Time{}
	more = len(rs) == batch
	var stampIDs, invalid []int64
	var stampAts []time.Time
	for _, r := range rs {
		explained, err := ValidateOrigin(r.Unit, r.Entity, r.Explained)
		if err != nil {
			invalid = append(invalid, r.ID)
			g.log.Warn("alerting_incident_grouper_decode", "org", tx.OrgID().String(), "origin_result", r.ID, "error", err.Error())
			continue
		}
		at := StampAt(r.CreatedAt, st.Watermark, st.Frontier)
		if r.At != nil {
			at = *r.At
		} else {
			stampIDs, stampAts = append(stampIDs, r.ID), append(stampAts, at)
		}
		at = at.UTC()
		onset, _ := UnitOnset(r.Unit)
		evs = append(evs, Event{ID: r.ID, Kind: Analysis, Incident: r.Incident, At: at,
			Origin: &Origin{Unit: r.Unit, Entity: r.Entity, Explained: explained, At: at, Onset: onset}})
		if r.Onset != nil && r.Unit != "" && r.Entity != "" {
			onsets[r.ID] = *r.Onset
		}
	}
	if err := tx.StampOriginResults(ctx, stampIDs, stampAts); err != nil {
		return nil, nil, 0, false, err
	}
	return evs, onsets, len(invalid), more, tx.DeleteOriginResults(ctx, invalid)
}

// dropObsolete removes from due every result whose origin episode is no longer live (ADR-0082
// decision A): one naming an onset (onsets) whose entity has no active member with a pending or
// firing instance of that episode start, read in the visit's transaction. A clear, and a result
// with no onset, are kept. It returns the events kept (in order) and the number removed.
func (g *Grouper) dropObsolete(ctx context.Context, tx *store.OrgTx, due []Event, onsets map[int64]time.Time) ([]Event, int, error) {
	if len(onsets) == 0 {
		return due, 0, nil
	}
	kept := due[:0:0]
	n := 0
	for _, e := range due {
		if onset, ok := onsets[e.ID]; ok && e.Kind == Analysis {
			live, err := tx.OriginEpisodeLive(ctx, e.Origin.Entity, onset)
			if err != nil {
				return nil, 0, err
			}
			if !live {
				n++
				g.log.Debug("alerting_incident_origin_obsolete", "org", tx.OrgID().String(), "origin_result", e.ID, "incident", e.Incident.String())
				continue
			}
		}
		kept = append(kept, e)
	}
	return kept, n, nil
}

// recover is the clean cut after the outbox prune passed the cursor (§4.4): every open incident
// ends at failed_at, every live alert enters afresh at its episode start, nothing held or retained
// is replayed, and the history before now (gap_until) is marked possibly incomplete.
func (g *Grouper) recover(ctx context.Context, tx *store.OrgTx, fence core.Fence, st store.GrouperState) (visit, error) {
	var v visit
	// The gap is Postgres time, as failed_at is (code review r1 #3).
	now, err := g.dbNow(ctx, tx)
	if err != nil {
		return v, err
	}
	live, err := tx.LiveInstances(ctx)
	if err != nil {
		return v, err
	}
	fresh := make([]Event, 0, len(live))
	for _, l := range live {
		if !validSeverity(l.Severity) {
			v.decode++
			continue
		}
		fresh = append(fresh, Event{Kind: Enter, Member: Member{Rule: l.Rule, Hash: l.LabelsHash}, Severity: l.Severity, Entity: l.Entity,
			At: l.Start.UTC(), Fresh: true, Title: title(l.Title, l.Rule), OwnerTeam: l.OwnerTeam})
	}
	SortEvents(fresh)
	evs := append([]Event{{Kind: Cut, At: *st.FailedAt}}, fresh...)
	if v.opened, _, _, v.touched, err = g.fold(ctx, tx, evs, openOnly, nil); err != nil {
		return v, err
	}
	if err := tx.DeleteAllPending(ctx); err != nil {
		return v, err
	}
	// The stage-1 results go with the held events (#693 §4.1): none is applied after the cut. The
	// run records go with them (#706 §4.4): the fresh incidents are touched and run afresh.
	if err := tx.DeleteAllOriginResults(ctx); err != nil {
		return v, err
	}
	if err := tx.DeleteAllOriginRuns(ctx); err != nil {
		return v, err
	}
	maxID, err := tx.MaxEventID(ctx)
	if err != nil {
		return v, err
	}
	w := now.Add(-Lateness)
	gap := now
	// The frontier is kept: no tick runs below it (the evaluator's floor, #694).
	if err := tx.SetGrouperState(ctx, store.GrouperWrite{AfterID: max(maxID, st.AfterID), CursorAt: &gap, Watermark: &w, Frontier: st.Frontier,
		GapUntil: &gap, SeenFailed: st.FailedAt}, fence.Token); err != nil {
		return v, err
	}
	g.log.Warn("alerting_incident_grouper_recovered", "org", tx.OrgID().String(), "failed_at", st.FailedAt.UTC().Format(time.RFC3339),
		"gap_until", gap.UTC().Format(time.RFC3339), "live", len(fresh), "opened", v.opened)
	return v, nil
}
