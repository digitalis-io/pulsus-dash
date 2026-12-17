// Package incidents groups alerts into incidents (#678, T16 §4.6, AI-039) and reads them back as
// the backtest's incident history (T16 §4.5 step 3, ALR-011).
//
// The grouper is a leader step after the evaluator: it reads the evaluator's transition events from
// the alert_events outbox, holds them until a watermark passes them, and folds them in event-time
// order into the incidents and incident_alerts tables, all in one fenced transaction per
// organisation. Settle and Fold are pure: the order of arrival and the batch boundaries do not
// change the result (prop:incident-fold-batching).
package incidents

import (
	"bytes"
	"context"
	"math"
	"slices"
	"time"

	"github.com/google/uuid"
)

const (
	// Lateness is L, how long an event may arrive after its event time and still be folded in order.
	Lateness = 2 * time.Minute
	// JoinScore is the least score that joins an incident (T16 §4.6).
	JoinScore = 0.45
	// activityWindow bounds the candidates (last activity) and a resolved incident's re-entry.
	activityWindow = 15 * time.Minute
	// onsetWindow is the time term's margin around an incident's onsets.
	onsetWindow = 10 * time.Minute
)

// Member is one alert: a rule's instance by its labels hash.
type Member struct {
	Rule uuid.UUID
	Hash [8]byte
}

// Kind is an event's kind. At equal times they fold in this order: Cut < Delete < Leave < Analysis <
// Enter.
type Kind int8

const (
	// Cut ends every open incident at its time (recovery only, §4.4).
	Cut Kind = iota
	// Delete is a rule's deletion: every active member of the rule leaves.
	Delete
	// Leave is an alert leaving its active state.
	Leave
	// Analysis is a stage-1 origin result for an incident (#693, ADR-0081): it sets the incident's
	// origin and may merge the open incidents sharing its unit; a clear (Origin.Unit "", #706)
	// removes the origin.
	Analysis
	// Enter is an alert entering Firing (or Pending at SEV1 or SEV2).
	Enter
)

// Origin is an incident's origin as stage 1 found it (#693, ADR-0081): the origin unit, the origin
// entity ("" none) and the entities it explains (sorted, unique, at most 500), at the event time of
// the result that set it.
type Origin struct {
	Unit, Entity string
	Explained    []string
	At           time.Time
	// Onset is the origin episode's start, read from a stage-1 unit (#706, T15-004; zero: unknown,
	// no age limit). Ended marks an origin whose episode is no longer live (the grouper checks it
	// before each fold, ADR-0082). Neither is stored.
	Onset time.Time
	Ended bool
}

// Event is one fold input. A Delete names its rule only (Member.Rule); a Cut names nothing; an
// Analysis names its incident and its origin (ID is the result row's id). Late is an event at or
// before the committed watermark; Fresh is a recovery Enter.
type Event struct {
	ID        int64
	Kind      Kind
	Member    Member
	Severity  string
	Entity    string
	At        time.Time
	Late      bool
	Fresh     bool
	Title     string
	OwnerTeam *uuid.UUID
	Incident  uuid.UUID
	Origin    *Origin
}

// Status is an incident's status.
type Status int8

const (
	// Open is an incident with at least one active member.
	Open Status = iota
	// Resolved is an incident whose members all left.
	Resolved
)

// Incident mirrors an incidents row (Number 0 until written) with its members.
type Incident struct {
	ID             uuid.UUID
	Number         int64
	Title          string
	Severity       string
	Status         Status
	OwnerTeam      *uuid.UUID
	OpenedAt       time.Time
	LastOnsetAt    time.Time
	LastActivityAt time.Time
	ResolvedAt     *time.Time
	// HumanResolved marks an incident a human resolved (resolved_by set, #695): it is never
	// re-entered, and the database keeps it resolved against any writer.
	HumanResolved bool
	// MergedInto is the incident this one merged into (#693): always a root, one hop; nil when not
	// merged. A merged incident is resolved and never changes again but for its MergedInto.
	MergedInto *uuid.UUID
	// Origin is the incident's latest origin (nil: none yet).
	Origin  *Origin
	Members map[Member]*MemberState
	Dirty   bool
	// fresh marks an incident opened by a Fresh Enter in this fold.
	fresh bool
	// reopened marks an incident this fold reopened (#695 §4.4: its ack is cleared).
	reopened bool
	// merged marks an incident this fold merged into another (written last, §4.3).
	merged bool
}

// Role is a member's role in its incident's origin analysis (#693): stored 'none', 'origin',
// 'victim'.
type Role int8

const (
	// RoleNone is a member the origin neither names nor explains (or an incident without one).
	RoleNone Role = iota
	// RoleOrigin is a member on the origin entity.
	RoleOrigin
	// RoleVictim is a member on an entity the origin explains.
	RoleVictim
)

// MemberState mirrors an incident_alerts row.
type MemberState struct {
	Entity      string
	JoinedAt    time.Time
	LastEnterAt time.Time
	Active      bool
	LeftAt      *time.Time
	Sticky      bool
	Role        Role
	Dirty       bool
}

// Repoint is a merge's path compression for the incidents not loaded (#693 §4.2): every incident
// merged into From now names Into.
type Repoint struct {
	From, Into uuid.UUID
}

// State is the incidents a fold may touch, loaded in number order; the ones it opens are appended.
// Repoints are appended per merge, in fold order.
type State struct {
	Incidents []*Incident
	Repoints  []Repoint
}

// Classify maps a transition's target state to an event kind (§4.2): firing, or pending at SEV1 or
// SEV2, enters; normal, resolved and paused leave; anything else is ignored (false).
func Classify(to, severity string) (Kind, bool) {
	switch to {
	case "firing":
		return Enter, true
	case "pending":
		if severity == "SEV1" || severity == "SEV2" {
			return Enter, true
		}
	case "normal", "resolved", "paused":
		return Leave, true
	}
	return 0, false
}

// Less orders events by (At, Kind, Rule, Hash, Incident, ID).
func Less(a, b Event) bool {
	if !a.At.Equal(b.At) {
		return a.At.Before(b.At)
	}
	if a.Kind != b.Kind {
		return a.Kind < b.Kind
	}
	if c := bytes.Compare(a.Member.Rule[:], b.Member.Rule[:]); c != 0 {
		return c < 0
	}
	if c := bytes.Compare(a.Member.Hash[:], b.Member.Hash[:]); c != 0 {
		return c < 0
	}
	if c := bytes.Compare(a.Incident[:], b.Incident[:]); c != 0 {
		return c < 0
	}
	return a.ID < b.ID
}

// Hops is the topology seam: the hops from entity e to the nearest of ents, -1 when there is no
// path within 3.
type Hops func(e string, ents []string) int

// SameEntity is the Hops of this release: 0 when e is not empty and one of ents, else -1.
func SameEntity(e string, ents []string) int {
	if e != "" && slices.Contains(ents, e) {
		return 0
	}
	return -1
}

// Score is T16 §4.6's score: 0.5·[origin] + 0.3·e^(−hops) (0 when hops < 0) + 0.2·[within].
func Score(origin bool, hops int, within bool) float64 {
	s := 0.0
	if origin {
		s += 0.5
	}
	if hops >= 0 {
		s += 0.3 * math.Exp(-float64(hops))
	}
	if within {
		s += 0.2
	}
	return s
}

// Stamp is the incident a folded transition touched (#694 §4.2): the member, the event time and
// the incident.
type Stamp struct {
	Member   Member
	At       time.Time
	Incident uuid.UUID
}

// Fold applies evs in the given order (the late ones, then the due ones) to s (§4.2). hops nil is
// SameEntity, scored over indexed candidates (#737): a join scores only the incidents with a
// member on the Enter's entity or an origin explaining it, the only ones that can reach JoinScore
// without a topology; a graph's hops scans every open incident, scoring only those whose origin or
// time term holds. Either way the result is the scan's. newID makes the id of each incident it
// opens. It returns the stamps (#694 §4.2): every Enter with the incident it touched (an active
// update, a closed interval, a re-entry, a join or a new incident) and every Leave that ended a
// member with the incident it left, in fold order; an ignored Leave, a Cut, a Delete, an Analysis
// (its merges included) and a recovery's Fresh Enter are not stamped. Each merge appends its
// Repoint to s.Repoints.
func Fold(s *State, evs []Event, hops Hops, newID func() uuid.UUID) []Stamp {
	st, _ := FoldCtx(context.Background(), s, evs, hops, newID)
	return st
}

// FoldCtx is Fold that checks ctx after every 256 candidates examined (the indexes' build, join
// scores, graph scans, merge sets, cut and delete scans) and then returns ctx.Err(): the state is partial, and the
// grouper's visit rolls back. It bounds nothing by itself; it lets a cancelled visit exit sooner.
func FoldCtx(ctx context.Context, s *State, evs []Event, hops Hops, newID func() uuid.UUID) ([]Stamp, error) {
	f := fold(ctx, s, evs, hops, newID, false)
	return f.stamps, f.err
}

// ctxEvery is how many candidates a fold examines between two checks of its context.
const ctxEvery = 256

// fold runs a fold; scan (tests only) makes every lookup a scan of the state, the reference the
// indexed lookups are checked against.
func fold(ctx context.Context, s *State, evs []Event, hops Hops, newID func() uuid.UUID, scan bool) *folder {
	f := &folder{s: s, hops: hops, newID: newID, ctx: ctx, scan: scan, of: map[Member][]*Incident{},
		pos: make(map[*Incident]int, len(s.Incidents)), byID: make(map[uuid.UUID]*Incident, len(s.Incidents)),
		byEntity: map[string][]*Incident{}, byExplain: map[string][]*Incident{}, byUnit: map[string][]*Incident{}}
	for i, c := range s.Incidents {
		if !f.step() {
			return f
		}
		f.pos[c], f.byID[c.ID] = i, c
		for m, ms := range c.Members {
			f.of[m] = append(f.of[m], c)
			add(f.byEntity, ms.Entity, c)
		}
		f.indexOrigin(c)
	}
	for _, e := range evs {
		switch e.Kind {
		case Cut:
			f.cut(e.At)
		case Delete:
			f.delete(e.Member.Rule, e.At)
		case Leave:
			f.leave(e)
		case Analysis:
			f.analysis(e)
		case Enter:
			f.enter(e)
		}
		if f.err != nil {
			break
		}
	}
	return f
}

// folder is one fold over a state: of indexes the incidents of each member, in state order; pos
// is each incident's state order and byID its id; byEntity, byExplain and byUnit list the
// incidents with a member on an entity, an origin explaining one, and an origin on a unit. The
// lists are supersets (an entry is never removed): every lookup dedupes them, orders them by pos
// and applies the scan's predicate.
type folder struct {
	s      *State
	hops   Hops // nil: SameEntity over the indexed candidates
	scan   bool // tests only: no index lookups, every candidate set scanned
	newID  func() uuid.UUID
	of     map[Member][]*Incident
	stamps []Stamp

	ctx  context.Context
	err  error
	seen int

	pos                         map[*Incident]int
	byID                        map[uuid.UUID]*Incident
	byEntity, byExplain, byUnit map[string][]*Incident
	// scored counts the join candidates scored; unitSeen the merge-set candidates examined.
	scored, unitSeen int
}

// step counts one candidate examined; every ctxEvery it checks the context. It reports false once
// the fold must stop (f.err is set).
func (f *folder) step() bool {
	if f.err != nil {
		return false
	}
	f.seen++
	if f.seen%ctxEvery == 0 {
		if err := f.ctx.Err(); err != nil {
			f.err = err
			return false
		}
	}
	return true
}

// add lists c under key k ("" is not indexed), once when c is already its last entry.
func add(idx map[string][]*Incident, k string, c *Incident) {
	if k == "" {
		return
	}
	if l := idx[k]; len(l) > 0 && l[len(l)-1] == c {
		return
	}
	idx[k] = append(idx[k], c)
}

// indexOrigin lists c under its origin's unit and explained entities.
func (f *folder) indexOrigin(c *Incident) {
	if c.Origin == nil {
		return
	}
	add(f.byUnit, c.Origin.Unit, c)
	for _, x := range c.Origin.Explained {
		add(f.byExplain, x, c)
	}
}

// open appends a new incident c to the state and the indexes.
func (f *folder) open(c *Incident) {
	f.pos[c], f.byID[c.ID] = len(f.s.Incidents), c
	f.s.Incidents = append(f.s.Incidents, c)
}

// lookup is the incidents of lists, each once, in state order.
func (f *folder) lookup(lists ...[]*Incident) []*Incident {
	n := 0
	for _, l := range lists {
		n += len(l)
	}
	out := make([]*Incident, 0, n)
	for _, l := range lists {
		out = append(out, l...)
	}
	slices.SortFunc(out, func(a, b *Incident) int { return f.pos[a] - f.pos[b] })
	return slices.Compact(out)
}

// stamp records that e touched c (a recovery's Fresh Enter is never stamped).
func (f *folder) stamp(e Event, c *Incident) {
	if !e.Fresh {
		f.stamps = append(f.stamps, Stamp{Member: e.Member, At: e.At, Incident: c.ID})
	}
}

func later(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

func earlier(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

// higher is the higher of two severities (SEV1 highest).
func higher(a, b string) string {
	if b != "" && (a == "" || b < a) {
		return b
	}
	return a
}

// end makes ms inactive at t (never before its last Enter).
func end(ms *MemberState, t time.Time) {
	t = later(t, ms.LastEnterAt)
	ms.Active, ms.LeftAt, ms.Dirty = false, &t, true
}

// settle resolves c when no member is active, at the latest member leave (fallback: at).
func settle(c *Incident, at time.Time) {
	if c.Status != Open {
		return
	}
	var last *time.Time
	for _, ms := range c.Members {
		if ms.Active {
			return
		}
		if ms.LeftAt != nil && (last == nil || ms.LeftAt.After(*last)) {
			last = ms.LeftAt
		}
	}
	t := at
	if last != nil {
		t = *last
	}
	c.Status, c.ResolvedAt, c.Dirty = Resolved, &t, true
}

// cut ends every open incident at at: its active members leave (at their last Enter if later).
func (f *folder) cut(at time.Time) {
	for _, c := range f.s.Incidents {
		if !f.step() {
			return
		}
		if c.Status != Open {
			continue
		}
		for _, ms := range c.Members {
			if ms.Active {
				end(ms, at)
			}
		}
		settle(c, at)
	}
}

// delete makes every active member of rule leave at its deletion time d.
func (f *folder) delete(rule uuid.UUID, d time.Time) {
	for _, c := range f.s.Incidents {
		if !f.step() {
			return
		}
		if c.Status != Open {
			continue
		}
		touched := false
		for m, ms := range c.Members {
			if m.Rule == rule && ms.Active {
				end(ms, d)
				touched = true
			}
		}
		if touched {
			c.LastActivityAt, c.Dirty = later(c.LastActivityAt, d), true
			settle(c, d)
		}
	}
}

// active is the incident m is active in, if any.
func (f *folder) active(m Member) (*Incident, *MemberState) {
	for _, c := range f.of[m] {
		if ms := c.Members[m]; ms.Active {
			return c, ms
		}
	}
	return nil, nil
}

// leave ends m's interval when it is active and the Leave is after its last Enter; otherwise the
// Leave closes an interval already folded, or one already closed, and is ignored.
func (f *folder) leave(e Event) {
	c, ms := f.active(e.Member)
	if c == nil || !e.At.After(ms.LastEnterAt) {
		return
	}
	end(ms, e.At)
	c.LastActivityAt, c.Dirty = later(c.LastActivityAt, e.At), true
	settle(c, e.At)
	f.stamp(e, c)
}

// onset records an Enter of an active member on c.
func onset(c *Incident, e Event) {
	c.LastOnsetAt = later(c.LastOnsetAt, e.At)
	c.LastActivityAt = later(c.LastActivityAt, e.At)
	c.Severity = higher(c.Severity, e.Severity)
	c.Dirty = true
}

func (f *folder) enter(e Event) {
	m := e.Member
	if c, ms := f.active(m); c != nil {
		ms.LastEnterAt, ms.Dirty = later(ms.LastEnterAt, e.At), true
		c.LastActivityAt = later(c.LastActivityAt, e.At)
		c.Severity = higher(c.Severity, e.Severity)
		c.Dirty = true
		f.stamp(e, c)
		return
	}
	if !e.Fresh {
		if f.closed(e) || f.reenter(e) {
			return
		}
	}
	f.join(e)
}

// closed handles an Enter inside an interval of m already closed (at or before its LeftAt): it
// only moves the incident's start. A late Enter considers the open incidents only: a resolved one
// may or may not be loaded (that depends on the other due events of the visit), so it never
// decides a late event, which then makes a fresh decision against the open incidents.
func (f *folder) closed(e Event) bool {
	var best *Incident
	var bestLeft time.Time
	for _, c := range f.of[e.Member] {
		ms := c.Members[e.Member]
		if ms.Active || ms.LeftAt == nil || e.At.After(*ms.LeftAt) || (e.Late && c.Status != Open) || c.MergedInto != nil {
			continue
		}
		if best == nil || ms.LeftAt.Before(bestLeft) {
			best, bestLeft = c, *ms.LeftAt
		}
	}
	if best == nil {
		return false
	}
	if e.At.Before(best.OpenedAt) {
		best.OpenedAt, best.Dirty = e.At, true
	}
	f.stamp(e, best)
	return true
}

// reenter makes m active again in the latest incident it left before the Enter that is open, or
// (not late) resolved within the activity window and not by a human (#695 §4.4: a human resolve is
// never re-entered; the Enter then joins or opens another) and not merged (#693: a moved member
// re-enters its copy in the survivor); a resolved one reopens.
func (f *folder) reenter(e Event) bool {
	var best *Incident
	var bestLeft time.Time
	for _, c := range f.of[e.Member] {
		ms := c.Members[e.Member]
		if ms.Active || ms.LeftAt == nil || !e.At.After(*ms.LeftAt) || c.MergedInto != nil {
			continue
		}
		ok := c.Status == Open || (!e.Late && !c.HumanResolved && c.ResolvedAt != nil && !c.ResolvedAt.Before(e.At.Add(-activityWindow)))
		if ok && (best == nil || !ms.LeftAt.Before(bestLeft)) {
			best, bestLeft = c, *ms.LeftAt
		}
	}
	if best == nil {
		return false
	}
	ms := best.Members[e.Member]
	ms.Active, ms.LeftAt, ms.LastEnterAt, ms.Dirty = true, nil, e.At, true
	if best.Status != Open {
		best.Status, best.ResolvedAt, best.reopened = Open, nil, true
	}
	onset(best, e)
	roles(best)
	f.stamp(e, best)
	return true
}

// join adds m to the best open candidate scoring at least JoinScore, or opens a new incident. A
// Fresh Enter considers only the incidents other Fresh Enters opened. The origin term holds when
// the candidate's origin explains the Enter's entity (#693). Without a topology (hops nil) the
// candidates are the incidents with a member on the entity or an origin explaining it: any other
// scores at most the time term, below JoinScore, and an Enter without an entity has none. A graph
// scans every incident, and skips one whose origin and time terms both fail (at most 0.3) before
// it reads the hops.
func (f *folder) join(e Event) {
	var cands []*Incident
	switch {
	case f.scan || f.hops != nil:
		cands = f.s.Incidents
	case e.Entity != "":
		cands = f.lookup(f.byEntity[e.Entity], f.byExplain[e.Entity])
	}
	var best *Incident
	bestScore := 0.0
	for _, c := range cands {
		if !f.step() {
			return
		}
		if c.Status != Open || c.MergedInto != nil || c.LastActivityAt.Before(e.At.Add(-activityWindow)) || (e.Fresh && !c.fresh) {
			continue
		}
		within := !e.At.Before(c.OpenedAt.Add(-onsetWindow)) && !e.At.After(c.LastOnsetAt.Add(onsetWindow))
		origin := originHolds(c.Origin, e.At) && e.Entity != "" && slices.Contains(c.Origin.Explained, e.Entity)
		if f.hops != nil && !origin && !within {
			continue
		}
		f.scored++
		var sc float64
		if f.hops == nil {
			sc = Score(origin, SameEntity(e.Entity, entities(c)), within)
		} else {
			sc = Score(origin, f.hops(e.Entity, entities(c)), within)
		}
		if sc < JoinScore {
			continue
		}
		if best == nil || sc > bestScore || (sc == bestScore && c.OpenedAt.Before(best.OpenedAt)) {
			best, bestScore = c, sc
		}
	}
	ms := &MemberState{Entity: e.Entity, JoinedAt: e.At, LastEnterAt: e.At, Active: true, Dirty: true}
	if best == nil {
		best = &Incident{ID: f.newID(), Title: e.Title, Severity: e.Severity, Status: Open, OwnerTeam: e.OwnerTeam,
			OpenedAt: e.At, LastOnsetAt: e.At, LastActivityAt: e.At, Members: map[Member]*MemberState{}, Dirty: true, fresh: e.Fresh}
		f.open(best)
	}
	if _, ok := best.Members[e.Member]; !ok {
		f.of[e.Member] = append(f.of[e.Member], best)
	}
	best.Members[e.Member] = ms
	add(f.byEntity, e.Entity, best)
	best.OpenedAt = earlier(best.OpenedAt, e.At)
	onset(best, e)
	roles(best)
	f.stamp(e, best)
}

// entities is c's distinct member entities.
func entities(c *Incident) []string {
	out := make([]string, 0, len(c.Members))
	for _, ms := range c.Members {
		if ms.Entity != "" && !slices.Contains(out, ms.Entity) {
			out = append(out, ms.Entity)
		}
	}
	return out
}

// leftOf is an inactive member's leave (its last Enter when none is recorded).
func leftOf(ms *MemberState) time.Time {
	if ms.LeftAt != nil {
		return *ms.LeftAt
	}
	return ms.LastEnterAt
}

// roleOf is the role of a member on entity under origin o (nil: none).
func roleOf(o *Origin, entity string) Role {
	switch {
	case o == nil || entity == "":
		return RoleNone
	case entity == o.Entity:
		return RoleOrigin
	case slices.Contains(o.Explained, entity):
		return RoleVictim
	}
	return RoleNone
}

// roles sets the role of every member of c from its origin, marking the changed ones dirty.
func roles(c *Incident) {
	for _, ms := range c.Members {
		if r := roleOf(c.Origin, ms.Entity); r != ms.Role {
			ms.Role, ms.Dirty = r, true
		}
	}
}

// frozen reports whether c never takes part in a merge: a human resolved it, or it has a sticky
// member (T16-042).
func frozen(c *Incident) bool {
	if c.HumanResolved {
		return true
	}
	for _, ms := range c.Members {
		if ms.Sticky {
			return true
		}
	}
	return false
}

// analysis applies a stage-1 result to its incident c (§4.2): ignored unless c is loaded, open and
// not merged. A clear (no unit, ADR-0082) removes c's origin and its members' roles and never
// merges. Otherwise c takes the origin and its members their roles; then the merge set E is c and
// every other open incident whose origin has the same unit, less the frozen ones. When c stays in
// E and E has two or more, the earliest of E in state order survives and the others merge into
// it, in state order.
func (f *folder) analysis(e Event) {
	if e.Origin == nil {
		return
	}
	c := f.byID[e.Incident]
	if f.scan {
		c = nil
		for _, x := range f.s.Incidents {
			if x.ID == e.Incident {
				c = x
				break
			}
		}
	}
	if c == nil || c.Status != Open || c.MergedInto != nil {
		return
	}
	if e.Origin.Unit == "" {
		c.Origin, c.Dirty = nil, true
		roles(c)
		return
	}
	o := *e.Origin
	o.At = e.At
	c.Origin, c.Dirty = &o, true
	f.indexOrigin(c)
	roles(c)
	if frozen(c) {
		return
	}
	var set []*Incident
	cands := f.s.Incidents
	if !f.scan {
		cands = f.lookup([]*Incident{c}, f.byUnit[o.Unit])
	}
	for _, x := range cands {
		if !f.step() {
			return
		}
		f.unitSeen++
		if x == c || (x.Status == Open && x.MergedInto == nil && x.Origin != nil && x.Origin.Unit == o.Unit && !frozen(x)) {
			set = append(set, x)
		}
	}
	if len(set) < 2 {
		return
	}
	t := set[0]
	for _, x := range set[1:] {
		f.merge(x, t, e.At)
	}
	t.Origin = &o
	f.indexOrigin(t)
	roles(t)
}

// merge merges s into t at at (§4.2): each member of s is combined into t's copy (active when
// either copy is; both inactive, over both intervals), then s's active members end at at; t takes
// the earlier opening, the later onset and activity and the higher severity; s resolves at at and
// names t, and every incident merged into s now names t (Repoint for the ones not loaded).
func (f *folder) merge(s, t *Incident, at time.Time) {
	for m, sm := range s.Members {
		tm, ok := t.Members[m]
		if !ok {
			x := *sm
			x.Dirty = true
			t.Members[m] = &x
			f.of[m] = append(f.of[m], t)
			add(f.byEntity, x.Entity, t)
			continue
		}
		tm.JoinedAt = earlier(tm.JoinedAt, sm.JoinedAt)
		tm.LastEnterAt = later(tm.LastEnterAt, sm.LastEnterAt)
		if tm.Active || sm.Active {
			tm.Active, tm.LeftAt = true, nil
		} else {
			left := later(leftOf(tm), leftOf(sm))
			tm.LeftAt = &left
		}
		tm.Dirty = true
	}
	for _, sm := range s.Members {
		if sm.Active {
			end(sm, at)
		}
	}
	t.OpenedAt = earlier(t.OpenedAt, s.OpenedAt)
	t.LastOnsetAt = later(t.LastOnsetAt, s.LastOnsetAt)
	t.LastActivityAt = later(t.LastActivityAt, s.LastActivityAt)
	t.Severity = higher(t.Severity, s.Severity)
	t.Dirty = true
	r := at
	into := t.ID
	s.Status, s.ResolvedAt, s.MergedInto, s.merged, s.Dirty = Resolved, &r, &into, true, true
	s.LastActivityAt = later(s.LastActivityAt, at)
	for _, x := range f.s.Incidents {
		if x.MergedInto != nil && *x.MergedInto == s.ID {
			y := t.ID
			x.MergedInto = &y
		}
	}
	f.s.Repoints = append(f.s.Repoints, Repoint{From: s.ID, Into: t.ID})
}
