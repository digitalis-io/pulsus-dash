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
	// defaultBatch is the events read per organisation visit.
	defaultBatch = 1000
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

// Options are the grouper's dependencies. Clock is the lease's Postgres clock; Hops nil is
// SameEntity; NewID nil is uuid.New; Batch 0 is 1000 events; Budget 0 is 300 ms; a nil Logger
// discards; a nil Registerer keeps the metrics unregistered.
type Options struct {
	DB         *store.Db
	Clock      func() time.Time
	Hops       Hops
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
	o      Options
	log    *slog.Logger
	opened prometheus.Counter
	failed *prometheus.CounterVec

	mu     sync.Mutex
	orgs   []core.OrgID
	orgsAt time.Time
	next   int
	idle   map[core.OrgID]time.Time
}

// New returns a grouper with its metrics registered on o.Registerer.
func New(o Options) (*Grouper, error) {
	if o.DB == nil || o.Clock == nil {
		return nil, errors.New("incidents: the grouper needs a database and a clock")
	}
	if o.Hops == nil {
		o.Hops = SameEntity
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
	g := &Grouper{o: o, log: o.Logger, idle: map[core.OrgID]time.Time{},
		opened: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_incidents_opened_total",
			Help: "Incidents the grouper opened."}),
		failed: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_incident_grouper_failed_total",
			Help: "Grouper failures: decode (an event body skipped) and tx (an organisation visit rolled back)."}, []string{"reason"}),
	}
	if g.log == nil {
		g.log = slog.New(slog.DiscardHandler)
	}
	g.failed.WithLabelValues("decode")
	g.failed.WithLabelValues("tx")
	if o.Registerer != nil {
		for _, c := range []prometheus.Collector{g.opened, g.failed} {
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
	read, held, decode, opened, stamped int
}

// Pass is one grouping pass through w: the organisations the evaluator's last pass wrote first
// (#694 §4.1; they skip the idle rule), then the others round-robin, no new one started after the
// budget. A fenced or ended term, or a cancelled pass, is returned; any other failure of an
// organisation is counted, logged and left for the next pass.
func (g *Grouper) Pass(ctx context.Context, w Writer) error {
	g.mu.Lock()
	defer g.mu.Unlock()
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
	token := w.Fence().Token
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
		if at, ok := g.idle[org]; ok && !written[org] && g.o.Clock().Sub(at) < idleEvery {
			continue
		}
		var v visit
		err := w.Write(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
			var err error
			v, err = g.visit(ctx, tx, w.Fence())
			return err
		})
		switch {
		case err == nil:
		case errors.Is(err, core.ErrFenced), errors.Is(err, leader.ErrNotLeader):
			return err
		case ctx.Err() != nil:
			return ctx.Err()
		default:
			g.failed.WithLabelValues("tx").Inc()
			g.log.Warn("alerting_incident_grouper_failed", "stage", "visit", "org", org.String(), "error", err.Error())
			continue
		}
		g.failed.WithLabelValues("decode").Add(float64(v.decode))
		g.opened.Add(float64(v.opened))
		if v.read == 0 && v.held == 0 {
			g.idle[org] = g.o.Clock()
		} else {
			delete(g.idle, org)
		}
		if v.read > 0 || v.opened > 0 {
			g.log.Debug("alerting_incident_grouper_visit", "org", org.String(), "read", v.read, "held", v.held, "opened", v.opened,
				"stamped", v.stamped)
		}
	}
	if n > 0 {
		g.next = (g.next + 1) % n
	}
	return nil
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

// visit is one organisation's grouping in the fenced transaction tx.
func (g *Grouper) visit(ctx context.Context, tx *store.OrgTx, fence core.Fence) (visit, error) {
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
	rows, err := tx.GroupEvents(ctx, st.AfterID, g.o.Batch)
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
	late, due, keep, w2, f2 := Settle(w, f, pending, fresh, len(rows) == g.o.Batch, now, fnew)
	// The held rows: the due ones go; the newly kept ones are written.
	wasHeld := make(map[int64]bool, len(held))
	for _, r := range held {
		wasHeld[r.ID] = true
	}
	for _, e := range due {
		if wasHeld[e.ID] {
			drop = append(drop, e.ID)
		}
	}
	var hold []store.PendingEvent
	for _, e := range keep {
		if !wasHeld[e.ID] {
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
		rules[e.Member.Rule] = true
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
		if v.opened, v.stamped, err = g.fold(ctx, tx, all, since); err != nil {
			return v, err
		}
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
// the Enters by their rules, folds, numbers the new incidents in state order and writes every
// changed row, then the stamps of the folded state transitions and the instances' incidents (#694
// §4.2): each changed member's instance names the incident it is active in; one that left names
// none, where it still names the one it left. It returns the incidents opened and the stamps.
func (g *Grouper) fold(ctx context.Context, tx *store.OrgTx, evs []Event, since time.Time) (int, int, error) {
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
		return 0, 0, err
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
		return 0, 0, err
	}
	s := stateOf(incs, members)
	stamps := Fold(s, evs, g.o.Hops, g.o.NewID)
	opened := 0
	for _, c := range s.Incidents {
		if c.Number != 0 {
			continue
		}
		if c.Number, err = tx.NextIncidentNumber(ctx); err != nil {
			return 0, 0, err
		}
		opened++
	}
	rows, mrows := dirtyRows(s)
	if err := tx.UpsertIncidents(ctx, rows, mrows); err != nil {
		return 0, 0, err
	}
	// A reopen clears the incident's ack (#695 §4.4), also when its leave and its re-entry were
	// folded in this one visit (the upsert's CASE sees only a stored resolve), and when the
	// incident resolved again later in the visit.
	var reopened []uuid.UUID
	for _, c := range s.Incidents {
		if c.reopened {
			reopened = append(reopened, c.ID)
		}
	}
	if err := tx.ClearIncidentAcks(ctx, reopened); err != nil {
		return 0, 0, err
	}
	ts := make([]store.TransitionStamp, 0, len(stamps))
	for _, st := range stamps {
		ts = append(ts, store.TransitionStamp{Rule: st.Member.Rule, LabelsHash: st.Member.Hash, At: st.At, Incident: st.Incident})
	}
	if err := tx.StampTransitions(ctx, ts); err != nil {
		return 0, 0, err
	}
	clearing, setting := instanceIncidents(s)
	if err := tx.ClearInstanceIncidents(ctx, clearing); err != nil {
		return 0, 0, err
	}
	return opened, len(ts), tx.SetInstanceIncidents(ctx, setting)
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
			HumanResolved: r.HumanResolved, Members: map[Member]*MemberState{}}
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
			Active: m.Active, LeftAt: m.LeftAt, Sticky: m.Sticky}
	}
	return s
}

// dirtyRows is the changed incidents and members of s as rows.
func dirtyRows(s *State) ([]store.IncidentRow, []store.IncidentMemberRow) {
	var rows []store.IncidentRow
	var mrows []store.IncidentMemberRow
	for _, c := range s.Incidents {
		if c.Dirty {
			st := store.IncidentOpen
			if c.Status == Resolved {
				st = store.IncidentResolved
			}
			rows = append(rows, store.IncidentRow{ID: c.ID, Number: c.Number, Title: c.Title, Severity: c.Severity, Status: st, OwnerTeam: c.OwnerTeam,
				OpenedAt: c.OpenedAt, LastOnsetAt: c.LastOnsetAt, LastActivityAt: c.LastActivityAt, ResolvedAt: c.ResolvedAt})
		}
		for m, ms := range c.Members {
			if ms.Dirty {
				mrows = append(mrows, store.IncidentMemberRow{Incident: c.ID, Rule: m.Rule, LabelsHash: m.Hash, Entity: ms.Entity, JoinedAt: ms.JoinedAt,
					LastEnterAt: ms.LastEnterAt, Active: ms.Active, LeftAt: ms.LeftAt})
			}
		}
	}
	return rows, mrows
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
	if v.opened, _, err = g.fold(ctx, tx, evs, openOnly); err != nil {
		return v, err
	}
	if err := tx.DeleteAllPending(ctx); err != nil {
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
