package history

import (
	"context"
	"encoding/binary"
	"math"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The incident reads (#695 part 1, T16 §4.15, §5.1): the list, the detail with its members and
// lanes, and the feed's facts. Every value derived from members comes from R, the members whose
// rule the caller may read (T11-024, T16-036); an incident with R empty is hidden: the unknown
// incident's 404, never listed or sent. The stored severity, title, status, times and owner team
// never reach the wire.

const (
	// incidentPageSize is a page of the feed's snapshot and of a rule notice's incidents.
	incidentPageSize = 500
	// maxEntityIDs bounds an incident's entityIds.
	maxEntityIDs = 50
	// maxDetailMembers bounds the detail's members (the active ones first).
	maxDetailMembers = 200
	// laneTransitionCap and laneNotificationCap bound a lane's rows in the window (more: truncated).
	laneTransitionCap   = 500
	laneNotificationCap = 200
	// timelineLead is the detail's timeline before the incident opened; timelineMax its longest span.
	timelineLead = 15 * time.Minute
	timelineMax  = 7 * 24 * time.Hour
)

// routeIncidents is the incident list's cursor route.
const routeIncidents route = 5

// IncidentFacts is one incident as stored, with every member and the redaction policy of the
// snapshot it was read in (#695 §3.2): what Build derives the API's incident from for any R. It
// holds no key: a member's instance id is made inside the read that needs it.
type IncidentFacts struct {
	ID         uuid.UUID
	Number     int64
	Status     store.IncidentStatus
	ResolvedBy *uuid.UUID
	AckedAt    *time.Time
	AckedBy    *uuid.UUID
	UnackedAt  *time.Time
	// names are of the users among AckedBy and ResolvedBy.
	names map[uuid.UUID]string
	// MergedInto is the incident this one merged into (#693; nil: not merged); MergedIntoNumber its
	// number, read by the detail only (0 otherwise).
	MergedInto       *uuid.UUID
	MergedIntoNumber int64
	// Members are in (joined_at, rule, labels_hash) order.
	Members []store.IncidentFactMember
	pol     redact.Policy
}

var _ core.AlertIncidents = (*Service)(nil)

func newFacts(h store.IncidentHead, members []store.IncidentFactMember, pol redact.Policy) *IncidentFacts {
	return &IncidentFacts{ID: h.ID, Number: h.Number, Status: h.Status, ResolvedBy: h.ResolvedBy, AckedAt: h.AckedAt, AckedBy: h.AckedBy,
		UnackedAt: h.UnackedAt, MergedInto: h.MergedInto, MergedIntoNumber: h.MergedIntoNumber, Members: members, pol: pol}
}

func (f *IncidentFacts) nameOf(id *uuid.UUID) string {
	if id == nil {
		return ""
	}
	return f.names[*id]
}

// Rules is the distinct rules of f's members, in member order.
func (f *IncidentFacts) Rules() []uuid.UUID {
	out := make([]uuid.UUID, 0, len(f.Members))
	for _, m := range f.Members {
		if !slices.Contains(out, m.Rule) {
			out = append(out, m.Rule)
		}
	}
	return out
}

// refs is the distinct rules of f's members as the authoriser sees them in f's snapshot.
func (f *IncidentFacts) refs() []core.RuleAuthzRef {
	out := make([]core.RuleAuthzRef, 0, len(f.Members))
	seen := map[uuid.UUID]bool{}
	for _, m := range f.Members {
		if !seen[m.Rule] {
			seen[m.Rule] = true
			out = append(out, m.Authz)
		}
	}
	return out
}

// readable is R: the members whose rule keep holds, in member order.
func (f *IncidentFacts) readable(keep map[uuid.UUID]bool) []store.IncidentFactMember {
	out := make([]store.IncidentFactMember, 0, len(f.Members))
	for _, m := range f.Members {
		if keep[m.Rule] {
			out = append(out, m)
		}
	}
	return out
}

// higherSeverity is the higher of two head severities (SEV1 highest; "" lowest).
func higherSeverity(a, b string) string {
	if b != "" && (a == "" || b < a) {
		return b
	}
	return a
}

// redactEntity redacts an entity as the entity_id label's value.
func redactEntity(p redact.Policy, e string) (string, error) {
	if e == "" {
		return "", nil
	}
	out, err := p.Apply("entity_id", e)
	if err != nil {
		return "", errRedaction
	}
	return out, nil
}

// Build derives the incident from R, the members whose rule keep holds (#695 §3.2): false when R
// is empty (hidden). Status is open iff A (R's active members) is not empty, else resolved at the
// latest leave over R; severity is R's highest head severity; the times are over R; unownedSince is
// nil when acked or when A is empty, else the later of the last unack and A's earliest last enter;
// the title and the first entity are R's earliest-joined member's (redacted); entityIds are R's
// redacted entities, sorted, at most 50; originEntity is the entity of R's earliest-joined member
// with role origin (redacted, #693); mergedInto names the survivor when the detail read its number.
func (f *IncidentFacts) Build(keep map[uuid.UUID]bool) (core.AlertIncident, bool, error) {
	r := f.readable(keep)
	if len(r) == 0 {
		return core.AlertIncident{}, false, nil
	}
	out := core.AlertIncident{ID: core.IncidentID(f.Number), Number: f.Number, AckedAt: f.AckedAt, AckedBy: f.AckedBy, AckedByName: f.nameOf(f.AckedBy), AlertCount: len(r)}
	var resolvedAt, unowned time.Time
	for i, m := range r {
		out.Severity = higherSeverity(out.Severity, m.Severity)
		act := m.LastEnterAt
		if m.LeftAt != nil && m.LeftAt.After(act) {
			act = *m.LeftAt
		}
		if i == 0 || m.JoinedAt.Before(out.OpenedAt) {
			out.OpenedAt = m.JoinedAt
		}
		if m.LastEnterAt.After(out.LastOnsetAt) {
			out.LastOnsetAt = m.LastEnterAt
		}
		if act.After(out.LastActivityAt) {
			out.LastActivityAt = act
		}
		switch {
		case m.Active:
			if out.ActiveAlertCount == 0 || m.LastEnterAt.Before(unowned) {
				unowned = m.LastEnterAt
			}
			out.ActiveAlertCount++
		case m.LeftAt != nil && m.LeftAt.After(resolvedAt):
			resolvedAt = *m.LeftAt
		}
	}
	if out.ActiveAlertCount > 0 {
		out.Status = core.IncidentStatusOpen
		if f.AckedAt == nil {
			if f.UnackedAt != nil && f.UnackedAt.After(unowned) {
				unowned = *f.UnackedAt
			}
			out.UnownedSince = &unowned
		}
	} else {
		out.Status = core.IncidentStatusResolved
		out.ResolvedAt = &resolvedAt
		out.ResolvedBy, out.ResolvedByName = f.ResolvedBy, f.nameOf(f.ResolvedBy)
	}
	out.CareScore = CareScore(out.Severity, out.Status, out.ActiveAlertCount)
	var err error
	if out.Title, err = redactText(f.pol, r[0].RuleTitle); err != nil {
		return core.AlertIncident{}, false, err
	}
	if out.FirstEntity, err = redactEntity(f.pol, r[0].Entity); err != nil {
		return core.AlertIncident{}, false, err
	}
	out.EntityIDs = []string{}
	for _, m := range r {
		e, err := redactEntity(f.pol, m.Entity)
		if err != nil {
			return core.AlertIncident{}, false, err
		}
		if e != "" && !slices.Contains(out.EntityIDs, e) {
			out.EntityIDs = append(out.EntityIDs, e)
		}
	}
	slices.Sort(out.EntityIDs)
	out.EntityIDs = out.EntityIDs[:min(len(out.EntityIDs), maxEntityIDs)]
	for _, m := range r {
		if m.Role == store.RoleOrigin && m.Entity != "" {
			if out.OriginEntity, err = redactEntity(f.pol, m.Entity); err != nil {
				return core.AlertIncident{}, false, err
			}
			break
		}
	}
	if f.MergedIntoNumber > 0 {
		out.MergedInto = core.IncidentID(f.MergedIntoNumber)
	}
	return out, true, nil
}

// Mine reports whether f is the caller's (#695 §4.2): every incident when all (D12), else one with
// a rule of R owned by one of teams.
func (f *IncidentFacts) Mine(keep map[uuid.UUID]bool, all bool, teams []uuid.UUID) bool {
	if all {
		return true
	}
	for _, m := range f.Members {
		if keep[m.Rule] && m.RuleTeam != nil && slices.Contains(teams, *m.RuleTeam) {
			return true
		}
	}
	return false
}

// keepRules is R's predicate over refs (#695 §3.2): the rules readable lets through (an id pinned
// to the owner team the snapshot sees) that check keeps (nil: every one of them).
func keepRules(ctx context.Context, rc *core.RequestCtx, readable core.RuleSet, check core.RuleReadFilter,
	refs []core.RuleAuthzRef) (map[uuid.UUID]bool, error) {
	keep := make(map[uuid.UUID]bool, len(refs))
	allowed := make([]core.RuleAuthzRef, 0, len(refs))
	for _, r := range refs {
		if readable.All {
			allowed = append(allowed, r)
			continue
		}
		for i, id := range readable.IDs {
			if id == r.ID && i < len(readable.OwnerTeams) && readable.OwnerTeams[i] == r.OwnerTeam {
				allowed = append(allowed, r)
				break
			}
		}
	}
	if check == nil {
		for _, r := range allowed {
			keep[r.ID] = true
		}
		return keep, nil
	}
	if len(allowed) == 0 {
		return keep, nil
	}
	ids, err := check(ctx, rc, allowed)
	if err != nil {
		return nil, err
	}
	for _, id := range ids {
		keep[id] = true
	}
	return keep, nil
}

// readFacts reads the facts of heads (in their order) in tx with policy pol.
func readFacts(ctx context.Context, tx *store.OrgTx, pol redact.Policy, heads []store.IncidentHead) ([]*IncidentFacts, error) {
	ids := make([]uuid.UUID, len(heads))
	for i, h := range heads {
		ids[i] = h.ID
	}
	ms, err := tx.IncidentFactMembers(ctx, ids)
	if err != nil {
		return nil, err
	}
	by := make(map[uuid.UUID][]store.IncidentFactMember, len(heads))
	for _, m := range ms {
		by[m.Incident] = append(by[m.Incident], m)
	}
	who := make([]*uuid.UUID, 0, 2*len(heads))
	for _, h := range heads {
		who = append(who, h.AckedBy, h.ResolvedBy)
	}
	names, err := tx.UserNames(ctx, who...)
	if err != nil {
		return nil, err
	}
	out := make([]*IncidentFacts, len(heads))
	for i, h := range heads {
		out[i] = newFacts(h, by[h.ID], pol)
		out[i].names = names
	}
	return out, nil
}

// factsOf reads the facts of the incidents refs, in refs' order (an incident gone is skipped).
func factsOf(ctx context.Context, tx *store.OrgTx, pol redact.Policy, refs []store.IncidentRef) ([]*IncidentFacts, error) {
	ids := make([]uuid.UUID, len(refs))
	for i, r := range refs {
		ids[i] = r.ID
	}
	byID, err := tx.IncidentsByID(ctx, ids)
	if err != nil {
		return nil, err
	}
	heads := make([]store.IncidentHead, 0, len(refs))
	for _, r := range refs {
		if h, ok := byID[r.ID]; ok {
			heads = append(heads, h)
		}
	}
	return readFacts(ctx, tx, pol, heads)
}

// orgRead runs fn in one READ ONLY snapshot of org with its policy (the feed's reads: no request,
// no scope; the caller filters what it sends).
func (s *Service) orgRead(ctx context.Context, org core.OrgID, fn func(ctx context.Context, rd *reader) error) error {
	return s.inTx(ctx, org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		return tx.SetStatementTimeout(ctx, statementTimeout)
	}, fn)
}

func (s *Service) incidentPageSize() int {
	if s.incidentPage > 0 {
		return s.incidentPage
	}
	return incidentPageSize
}

// IncidentFactsByID reads the facts of ids in one READ ONLY snapshot of org (an unknown id is
// absent).
func (s *Service) IncidentFactsByID(ctx context.Context, org core.OrgID, ids []uuid.UUID) (map[uuid.UUID]*IncidentFacts, error) {
	out := make(map[uuid.UUID]*IncidentFacts, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	err := s.orgRead(ctx, org, func(ctx context.Context, rd *reader) error {
		refs := make([]store.IncidentRef, len(ids))
		for i, id := range ids {
			refs[i] = store.IncidentRef{ID: id}
		}
		fs, err := factsOf(ctx, rd.tx, rd.pol, refs)
		for _, f := range fs {
			out[f.ID] = f
		}
		return err
	})
	return out, err
}

// IncidentFactsOpenPage reads one page of org's stored-open incidents below number before (≤ 0:
// from the newest), number descending, at most 500, in its own snapshot; next is the page's last
// number, 0 when done.
func (s *Service) IncidentFactsOpenPage(ctx context.Context, org core.OrgID, before int64) ([]*IncidentFacts, int64, error) {
	if before <= 0 {
		before = math.MaxInt64
	}
	size := s.incidentPageSize()
	var out []*IncidentFacts
	var next int64
	err := s.orgRead(ctx, org, func(ctx context.Context, rd *reader) error {
		refs, err := rd.tx.IncidentOpenPage(ctx, before, size)
		if err != nil {
			return err
		}
		if len(refs) == size {
			next = refs[len(refs)-1].Number
		}
		out, err = factsOf(ctx, rd.tx, rd.pol, refs)
		return err
	})
	return out, next, err
}

// IncidentsOfRule reads one page of org's stored-open incidents with a member of rule, below
// number before (≤ 0: from the newest), at most 500; next is 0 when done.
func (s *Service) IncidentsOfRule(ctx context.Context, org core.OrgID, rule uuid.UUID, before int64) ([]uuid.UUID, int64, error) {
	if before <= 0 {
		before = math.MaxInt64
	}
	size := s.incidentPageSize()
	var out []uuid.UUID
	var next int64
	err := s.db.TxWith(ctx, org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.SetStatementTimeout(ctx, statementTimeout); err != nil {
			return err
		}
		refs, err := tx.IncidentsOfRule(ctx, rule, before, size)
		if err != nil {
			return err
		}
		for _, r := range refs {
			out = append(out, r.ID)
		}
		if len(refs) == size {
			next = refs[len(refs)-1].Number
		}
		return nil
	})
	return out, next, classify(ctx, err)
}

// incidentFilter binds a list cursor to its status and window.
func incidentFilter(status string, from, to *time.Time) [32]byte {
	ms := func(t *time.Time) string {
		if t == nil {
			return ""
		}
		return strconv.FormatInt(t.UnixMilli(), 10)
	}
	return filterHash("incidents", status, ms(from), ms(to))
}

// inWindow reports whether row's span [openedAt, lastActivityAt] (open: no end) overlaps
// [from, to] (either nil: unbounded).
func inWindow(row core.AlertIncident, from, to *time.Time) bool {
	if from != nil && row.Status != core.IncidentStatusOpen && row.LastActivityAt.Before(*from) {
		return false
	}
	return to == nil || !row.OpenedAt.After(*to)
}

// Incidents implements core.AlertIncidents: a page of the incidents visible to the caller (R not
// empty), number descending, whose status and span, derived from R as the read check leaves it,
// match the filter (#695 code review r1 #2). The page scans batches of the incidents with a member
// of Readable (only stored-open ones for the open filter) and keeps the matches, at most
// scanFactor × limit incidents: a page that stops there is short and carries the cursor at the
// last incident scanned.
func (s *Service) Incidents(ctx context.Context, rc *core.RequestCtx, q core.AlertIncidentQuery) (core.AlertIncidentPage, error) {
	status := q.Status
	if status == "" {
		status = core.IncidentStatusOpen
	}
	filter := incidentFilter(status, q.From, q.To)
	limit := max(q.Limit, 1)
	scanCap := scanFactor * limit
	var out core.AlertIncidentPage
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		before := int64(math.MaxInt64)
		if q.Cursor != "" {
			c, err := openCursor(rd.k, q.Cursor, routeIncidents, filter, nil, nil)
			if err != nil || len(c.pos) != 8 {
				return core.ErrCursorInvalid
			}
			before = int64(binary.BigEndian.Uint64(c.pos)) //nolint:gosec // written by Incidents
		}
		out.Items = []core.AlertIncident{}
		scanned := 0
		var last int64
		more := false
	scan:
		for {
			want := min(max(limit, scanBatch), scanCap-scanned)
			refs, err := rd.tx.IncidentPage(ctx, store.IncidentPageFilter{Readable: q.Readable, OpenOnly: status == core.IncidentStatusOpen,
				Before: before, Limit: want + 1})
			if err != nil {
				return err
			}
			end := len(refs) <= want
			refs = refs[:min(len(refs), want)]
			fs, err := factsOf(ctx, rd.tx, rd.pol, refs)
			if err != nil {
				return err
			}
			var all []core.RuleAuthzRef
			seen := map[uuid.UUID]bool{}
			for _, f := range fs {
				for _, r := range f.refs() {
					if !seen[r.ID] {
						seen[r.ID] = true
						all = append(all, r)
					}
				}
			}
			keep, err := keepRules(ctx, rc, q.Readable, q.ReadCheck, all)
			if err != nil {
				return err
			}
			byID := make(map[uuid.UUID]*IncidentFacts, len(fs))
			for _, f := range fs {
				byID[f.ID] = f
			}
			for i, r := range refs {
				scanned++
				last = r.Number
				f, ok := byID[r.ID]
				if !ok {
					continue
				}
				row, ok, err := f.Build(keep)
				if err != nil {
					return err
				}
				if !ok || (status != core.IncidentStatusAll && row.Status != status) || !inWindow(row, q.From, q.To) {
					continue
				}
				out.Items = append(out.Items, row)
				if len(out.Items) == limit {
					more = i < len(refs)-1 || !end
					break scan
				}
			}
			switch {
			case end:
				break scan
			case scanned >= scanCap:
				more = true
				break scan
			}
			before = last
		}
		if more {
			pos := binary.BigEndian.AppendUint64(nil, uint64(last)) //nolint:gosec // a number ≥ 1
			var err error
			if out.NextCursor, err = sealCursor(rd.k, cursor{route: routeIncidents, filter: filter, pos: pos}); err != nil {
				return err
			}
		}
		return nil
	})
	return out, err
}

// Incident implements core.AlertIncidents: one incident with at most 200 members of R (the active
// ones first, then by joined time) and their lanes over [openedAt − 15 min, resolvedAt or now],
// at most its last 7 days. An id that does not parse, an unknown incident and a hidden one are
// core.ErrNotFound alike.
func (s *Service) Incident(ctx context.Context, rc *core.RequestCtx, id string, readable core.RuleSet, check core.RuleReadFilter) (core.AlertIncidentDetail, error) {
	n, ok := core.ParseIncidentID(id)
	if !ok {
		return core.AlertIncidentDetail{}, core.ErrNotFound
	}
	var out core.AlertIncidentDetail
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		head, err := rd.tx.IncidentByNumber(ctx, n, false)
		if err != nil {
			return err
		}
		fs, err := readFacts(ctx, rd.tx, rd.pol, []store.IncidentHead{head})
		if err != nil {
			return err
		}
		f := fs[0]
		keep, err := keepRules(ctx, rc, readable, check, f.refs())
		if err != nil {
			return err
		}
		row, ok, err := f.Build(keep)
		if err != nil {
			return err
		}
		if !ok {
			return core.ErrNotFound
		}
		out.AlertIncident = row
		r := f.readable(keep)
		slices.SortStableFunc(r, func(a, b store.IncidentFactMember) int {
			switch {
			case a.Active == b.Active:
				return 0
			case a.Active:
				return -1
			}
			return 1
		})
		if len(r) > maxDetailMembers {
			r, out.MembersTruncated = r[:maxDetailMembers], true
		}
		out.Members = make([]core.AlertIncidentMember, 0, len(r))
		keys := make([]core.InstanceKey, 0, len(r))
		for _, m := range r {
			mm, err := rd.member(m)
			if err != nil {
				return err
			}
			out.Members = append(out.Members, mm)
			keys = append(keys, core.InstanceKey{Rule: m.Rule, LabelsHash: m.LabelsHash})
		}
		to := s.now().UTC()
		if row.ResolvedAt != nil {
			to = *row.ResolvedAt
		}
		from := row.OpenedAt.Add(-timelineLead)
		if to.Sub(from) > timelineMax {
			from = to.Add(-timelineMax)
		}
		if to.Before(from) {
			to = from
		}
		out.TimelineFrom, out.TimelineTo = from, to
		// The window's end is inclusive: the leave that resolved the incident is in its lanes.
		end := to.Add(time.Microsecond)
		trs, err := rd.tx.IncidentLaneTransitions(ctx, keys, from, end)
		if err != nil {
			return err
		}
		nts, err := rd.tx.IncidentLaneNotifications(ctx, keys, from, end)
		if err != nil {
			return err
		}
		out.Lanes = buildLanes(len(keys), from, trs, nts)
		return nil
	})
	return out, err
}

// member is R's member m as the detail shows it: its instance id under K, its labels, entity and
// rule title redacted.
func (rd *reader) member(m store.IncidentFactMember) (core.AlertIncidentMember, error) {
	labels, err := redactMap(rd.pol, m.Labels)
	if err != nil {
		return core.AlertIncidentMember{}, err
	}
	title, err := redactText(rd.pol, m.RuleTitle)
	if err != nil {
		return core.AlertIncidentMember{}, err
	}
	entity, err := redactEntity(rd.pol, m.Entity)
	if err != nil {
		return core.AlertIncidentMember{}, err
	}
	role := string(m.Role)
	if role == "" {
		role = string(store.RoleNone)
	}
	return core.AlertIncidentMember{Rule: m.RuleUID, RuleTitle: title, Instance: instanceID(rd.k, m.Rule, m.LabelsHash), Labels: labels,
		EntityID: entity, Severity: m.Severity, State: m.State, JoinedAt: m.JoinedAt, LeftAt: m.LeftAt, Active: m.Active, Sticky: m.Sticky, Role: role}, nil
}

// buildLanes makes n lanes from the window's rows (Ord i + 1 is lane i): the state spans (the
// state before the window starts at from; a normal span is not shown; the last one is open), the
// human acks and the notifications; a lane with more than 500 transitions or 200 notifications in
// the window keeps the first ones and is truncated.
func buildLanes(n int, from time.Time, trs []store.LaneTransition, nts []store.LaneNotification) []core.AlertIncidentLane {
	lanes := make([]core.AlertIncidentLane, n)
	type open struct {
		state string
		from  time.Time
		set   bool
	}
	cur := make([]open, n)
	counts := make([]int, n)
	for i := range lanes {
		lanes[i] = core.AlertIncidentLane{Spans: []core.IncidentSpan{}, Acks: []core.IncidentAckMark{}, Notifications: []core.IncidentNotificationMark{}}
	}
	for _, r := range trs {
		i := r.Ord - 1
		if i < 0 || i >= n {
			continue
		}
		if r.Before {
			cur[i] = open{state: r.ToState, from: from, set: true}
			continue
		}
		if counts[i]++; counts[i] > laneTransitionCap {
			lanes[i].Truncated = true
			continue
		}
		if r.Kind != "state" {
			lanes[i].Acks = append(lanes[i].Acks, core.IncidentAckMark{At: r.At, Acked: r.FlagsAfter&1 != 0})
			continue
		}
		if c := cur[i]; c.set && c.state != core.StateNormal {
			at := r.At
			lanes[i].Spans = append(lanes[i].Spans, core.IncidentSpan{State: c.state, From: c.from, To: &at})
		}
		cur[i] = open{state: r.ToState, from: r.At, set: true}
	}
	for i, c := range cur {
		if c.set && c.state != core.StateNormal {
			lanes[i].Spans = append(lanes[i].Spans, core.IncidentSpan{State: c.state, From: c.from})
		}
	}
	ncount := make([]int, n)
	for _, r := range nts {
		i := r.Ord - 1
		if i < 0 || i >= n {
			continue
		}
		if ncount[i]++; ncount[i] > laneNotificationCap {
			lanes[i].Truncated = true
			continue
		}
		lanes[i].Notifications = append(lanes[i].Notifications, core.IncidentNotificationMark{At: r.At, SentAs: r.SentAs,
			IntegrationKind: r.IntegrationKind, Outcome: r.Outcome})
	}
	return lanes
}
