package store

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The incident grouper's store (#678, T16 §4.6, T11 §4.5). Every method runs in the caller's
// organisation-bound transaction: the grouper's are fenced by the leader's token; the history
// read is the request organisation's snapshot.

// GrouperState is an organisation's grouper row; the zero value is no row.
type GrouperState struct {
	AfterID   int64
	CursorAt  *time.Time // the event time of the last event read
	Watermark *time.Time
	FailedAt  *time.Time
	GapUntil  *time.Time
	CreatedAt time.Time  // the first visit (or the prune's insert)
	UpdatedAt time.Time  // the last visit
	Frontier  *time.Time // the evaluator's frontier last used (#694); nil: none
}

// GroupEvent is an outbox transition event the grouper reads.
type GroupEvent struct {
	ID         int64
	Rule       uuid.UUID
	LabelsHash [8]byte
	Body       []byte
}

// PendingEvent is an event the grouper holds until the watermark passes it.
type PendingEvent struct {
	ID         int64
	At         time.Time
	Rule       uuid.UUID
	LabelsHash [8]byte
	Body       []byte
}

// LiveAlert is a live alert at the grouper's recovery: firing, or pending at SEV1 or SEV2.
type LiveAlert struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	Entity     string
	Severity   string
	Start      time.Time
	Title      string
	OwnerTeam  *uuid.UUID
}

// RuleMeta is a rule's title and owner team.
type RuleMeta struct {
	Title     string
	OwnerTeam *uuid.UUID
}

// IncidentStatus is an incident row's status.
type IncidentStatus string

// The incident statuses (incidents.status).
const (
	IncidentOpen     IncidentStatus = "open"
	IncidentResolved IncidentStatus = "resolved"
)

// IncidentRow is an incidents row.
type IncidentRow struct {
	ID             uuid.UUID
	Number         int64
	Title          string
	Severity       string
	Status         IncidentStatus
	OwnerTeam      *uuid.UUID
	OpenedAt       time.Time
	LastOnsetAt    time.Time
	LastActivityAt time.Time
	ResolvedAt     *time.Time
	// HumanResolved marks a human resolve (resolved_by set, #695): read only, never written here.
	HumanResolved bool
	// MergedInto is the incident this one merged into (#693; nil: not merged).
	MergedInto *uuid.UUID
	// Origin is the incident's latest stage-1 origin (#693; nil: none).
	Origin *IncidentOrigin
}

// IncidentOrigin is an incident's origin columns (#693): the unit, the entity ("" none), the
// explained entities and the result's event time.
type IncidentOrigin struct {
	Unit      string
	Entity    string
	Explained []string
	At        time.Time
}

// MemberRole is a member's role in its incident's origin analysis (incident_alerts.role, #693).
type MemberRole string

// The member roles.
const (
	RoleNone   MemberRole = "none"
	RoleOrigin MemberRole = "origin"
	RoleVictim MemberRole = "victim"
)

// IncidentMemberRow is an incident_alerts row; Entity "" is no entity.
type IncidentMemberRow struct {
	Incident    uuid.UUID
	Rule        uuid.UUID
	LabelsHash  [8]byte
	Entity      string
	JoinedAt    time.Time
	LastEnterAt time.Time
	Active      bool
	LeftAt      *time.Time
	Sticky      bool
	Role        MemberRole
}

// OriginResult is a stage-1 origin result (incident_origin_results, ADR-0081): At is its event
// time, nil until the grouper's first read stamps it; Onset its origin episode's start (#706,
// ADR-0082; nil: not checked at fold); Unit "" a clear.
type OriginResult struct {
	ID        int64
	Incident  uuid.UUID
	Unit      string
	Entity    string
	Explained []string
	CreatedAt time.Time
	At        *time.Time
	Onset     *time.Time
}

// IncidentFactMember is one member of an incident as the incident API reads it (#695): the
// incident_alerts row, its rule (uid, title, owner team id, head severity, the rule as the
// authoriser sees it) and its instance's current state and labels ("normal" and nil without an
// instance row).
type IncidentFactMember struct {
	Incident    uuid.UUID
	Rule        uuid.UUID
	LabelsHash  [8]byte
	Entity      string
	JoinedAt    time.Time
	LastEnterAt time.Time
	Active      bool
	LeftAt      *time.Time
	Sticky      bool
	Role        MemberRole
	RuleUID     string
	RuleTitle   string
	RuleTeam    *uuid.UUID
	Severity    string
	Authz       core.RuleAuthzRef
	State       string
	Labels      []byte
}

// GrouperHealth is what the history read needs of the grouper: failed_at and gap_until.
type GrouperHealth struct {
	FailedAt *time.Time
	GapUntil *time.Time
}

// IncidentHistoryRow is one incident of the history read.
type IncidentHistoryRow struct {
	ID         uuid.UUID
	Number     int64
	OpenedAt   time.Time
	ResolvedAt *time.Time
	Entities   []string
}

func nullUUIDPtr(u *uuid.UUID) pgtype.UUID {
	if u == nil {
		return pgtype.UUID{}
	}
	return pgUUID(*u)
}

// GrouperState locks and reads the organisation's grouper row (the zero state when absent).
func (t *OrgTx) GrouperState(ctx context.Context) (GrouperState, error) {
	rows, err := t.q.GrouperState(ctx, pgUUID(t.org))
	if err != nil {
		return GrouperState{}, fmt.Errorf("store: grouper state: %w", err)
	}
	if len(rows) == 0 {
		return GrouperState{}, nil
	}
	r := rows[0]
	return GrouperState{AfterID: r.AfterID, CursorAt: stampPtr(r.CursorAt), Watermark: stampPtr(r.Watermark), FailedAt: stampPtr(r.FailedAt),
		GapUntil: stampPtr(r.GapUntil), CreatedAt: r.CreatedAt.Time, UpdatedAt: r.UpdatedAt.Time, Frontier: stampPtr(r.Frontier)}, nil
}

// GrouperWrite is what a grouper visit writes to its state row: the cursor and its event time, the
// watermark and the frontier (nil: none) and the gap; failed_at is cleared only while it is still
// SeenFailed (nil for a normal visit).
type GrouperWrite struct {
	AfterID                       int64
	CursorAt, Watermark, Frontier *time.Time
	GapUntil, SeenFailed          *time.Time
}

// SetGrouperState writes the grouper's state row under fence.
func (t *OrgTx) SetGrouperState(ctx context.Context, w GrouperWrite, fence int64) error {
	if err := t.q.SetGrouperState(ctx, dbgen.SetGrouperStateParams{OrgID: pgUUID(t.org), AfterID: w.AfterID, CursorAt: nullStamp(w.CursorAt),
		Watermark: nullStamp(w.Watermark), Fencing: fence, GapUntil: nullStamp(w.GapUntil), Frontier: nullStamp(w.Frontier),
		SeenFailed: nullStamp(w.SeenFailed)}); err != nil {
		return fmt.Errorf("store: set grouper state: %w", err)
	}
	return nil
}

// GroupEvents reads at most n transition events after afterID, in id order.
func (t *OrgTx) GroupEvents(ctx context.Context, afterID int64, n int) ([]GroupEvent, error) {
	rows, err := t.q.GroupEvents(ctx, dbgen.GroupEventsParams{OrgID: pgUUID(t.org), AfterID: afterID, N: int32(min(max(n, 1), 1<<20))}) // #nosec G115 -- bounded
	if err != nil {
		return nil, fmt.Errorf("store: group events: %w", err)
	}
	out := make([]GroupEvent, 0, len(rows))
	for _, r := range rows {
		out = append(out, GroupEvent{ID: r.ID, Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash), Body: []byte(r.Body)})
	}
	return out, nil
}

// LoadPending reads the held events in id order (the caller parses their bodies again).
func (t *OrgTx) LoadPending(ctx context.Context) ([]GroupEvent, error) {
	rows, err := t.q.LoadPending(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: load pending: %w", err)
	}
	out := make([]GroupEvent, 0, len(rows))
	for _, r := range rows {
		out = append(out, GroupEvent{ID: r.EventID, Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash), Body: []byte(r.Body)})
	}
	return out, nil
}

// InsertPending holds evs (an id already held is kept as it is).
func (t *OrgTx) InsertPending(ctx context.Context, evs []PendingEvent) error {
	if len(evs) == 0 {
		return nil
	}
	p := dbgen.InsertPendingParams{OrgID: pgUUID(t.org)}
	for _, e := range evs {
		p.EventIds = append(p.EventIds, e.ID)
		p.Ats = append(p.Ats, stamp(e.At))
		p.RuleIds = append(p.RuleIds, pgUUID(e.Rule))
		p.LabelsHashes = append(p.LabelsHashes, e.LabelsHash[:])
		p.Bodies = append(p.Bodies, string(e.Body))
	}
	if err := t.q.InsertPending(ctx, p); err != nil {
		return fmt.Errorf("store: insert pending: %w", err)
	}
	return nil
}

// DeletePending deletes the held events ids.
func (t *OrgTx) DeletePending(ctx context.Context, ids []int64) error {
	if len(ids) == 0 {
		return nil
	}
	if err := t.q.DeletePending(ctx, dbgen.DeletePendingParams{OrgID: pgUUID(t.org), EventIds: ids}); err != nil {
		return fmt.Errorf("store: delete pending: %w", err)
	}
	return nil
}

// DeleteAllPending deletes every held event (the recovery).
func (t *OrgTx) DeleteAllPending(ctx context.Context) error {
	if err := t.q.DeleteAllPending(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: delete all pending: %w", err)
	}
	return nil
}

// RuleDeletions is the deletion time of the deleted rules among ids and of every deleted rule with
// an active incident member.
func (t *OrgTx) RuleDeletions(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]time.Time, error) {
	rows, err := t.q.RuleDeletions(ctx, dbgen.RuleDeletionsParams{OrgID: pgUUID(t.org), Ids: pgUUIDs(ids)})
	if err != nil {
		return nil, fmt.Errorf("store: rule deletions: %w", err)
	}
	out := make(map[uuid.UUID]time.Time, len(rows))
	for _, r := range rows {
		out[uuid.UUID(r.ID.Bytes)] = r.DeletedAt.Time
	}
	return out, nil
}

// LiveInstances reads the live alerts of the rules not deleted (the recovery, §4.4).
func (t *OrgTx) LiveInstances(ctx context.Context) ([]LiveAlert, error) {
	rows, err := t.q.LiveInstances(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: live instances: %w", err)
	}
	out := make([]LiveAlert, 0, len(rows))
	for _, r := range rows {
		out = append(out, LiveAlert{Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash), Entity: r.Entity, Severity: r.Severity,
			Start: pgTime(r.Start), Title: r.Title, OwnerTeam: uuidPtr(r.OwnerTeamID)})
	}
	return out, nil
}

// MaxEventID is the organisation's highest outbox id (0 for none).
func (t *OrgTx) MaxEventID(ctx context.Context) (int64, error) {
	id, err := t.q.MaxEventId(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: max event id: %w", err)
	}
	return id, nil
}

// LoadIncidents reads the open incidents and those resolved at or after since, in number order,
// with their members.
func (t *OrgTx) LoadIncidents(ctx context.Context, since time.Time) ([]IncidentRow, []IncidentMemberRow, error) {
	rows, err := t.q.LoadIncidents(ctx, dbgen.LoadIncidentsParams{OrgID: pgUUID(t.org), Since: stamp(since)})
	if err != nil {
		return nil, nil, fmt.Errorf("store: load incidents: %w", err)
	}
	incs := make([]IncidentRow, 0, len(rows))
	ids := make([]pgtype.UUID, 0, len(rows))
	for _, r := range rows {
		row := IncidentRow{ID: uuid.UUID(r.ID.Bytes), Number: r.Number, Title: r.Title, Severity: r.Severity,
			Status: IncidentStatus(r.Status), OwnerTeam: uuidPtr(r.OwnerTeamID), OpenedAt: r.OpenedAt.Time, LastOnsetAt: r.LastOnsetAt.Time,
			LastActivityAt: r.LastActivityAt.Time, ResolvedAt: stampPtr(r.ResolvedAt), HumanResolved: r.HumanResolved, MergedInto: uuidPtr(r.MergedInto)}
		if r.OriginUnit.Valid && r.OriginAt.Valid {
			row.Origin = &IncidentOrigin{Unit: r.OriginUnit.String, Entity: r.OriginEntityKey.String, Explained: r.OriginExplained, At: r.OriginAt.Time}
		}
		incs = append(incs, row)
		ids = append(ids, r.ID)
	}
	if len(ids) == 0 {
		return incs, nil, nil
	}
	ms, err := t.q.LoadIncidentMembers(ctx, dbgen.LoadIncidentMembersParams{OrgID: pgUUID(t.org), Ids: ids})
	if err != nil {
		return nil, nil, fmt.Errorf("store: load incident members: %w", err)
	}
	members := make([]IncidentMemberRow, 0, len(ms))
	for _, m := range ms {
		members = append(members, IncidentMemberRow{Incident: uuid.UUID(m.IncidentID.Bytes), Rule: uuid.UUID(m.RuleID.Bytes), LabelsHash: hash8(m.LabelsHash),
			Entity: m.EntityKey.String, JoinedAt: m.JoinedAt.Time, LastEnterAt: m.LastEnterAt.Time, Active: m.Active, LeftAt: stampPtr(m.LeftAt),
			Sticky: m.Sticky, Role: MemberRole(m.Role)})
	}
	return incs, members, nil
}

// TakeIncidentNumbers takes the organisation's next n consecutive incident numbers (INC-n, 1
// first) in one statement and returns the first (#737). n must be at least 1 (else an error and
// no statement). The sequence row stays locked until the transaction ends: a concurrent visit
// waits, and a rollback uses none up.
func (t *OrgTx) TakeIncidentNumbers(ctx context.Context, n int) (int64, error) {
	if n < 1 {
		return 0, fmt.Errorf("store: take incident numbers: n %d", n)
	}
	first, err := t.q.TakeIncidentNumbers(ctx, dbgen.TakeIncidentNumbersParams{OrgID: pgUUID(t.org), N: int64(n)})
	if err != nil {
		return 0, fmt.Errorf("store: take incident numbers: %w", err)
	}
	return first, nil
}

// RuleMeta reads the title and owner team of the rules ids.
func (t *OrgTx) RuleMeta(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]RuleMeta, error) {
	if len(ids) == 0 {
		return map[uuid.UUID]RuleMeta{}, nil
	}
	rows, err := t.q.RuleMeta(ctx, dbgen.RuleMetaParams{OrgID: pgUUID(t.org), Ids: pgUUIDs(ids)})
	if err != nil {
		return nil, fmt.Errorf("store: rule meta: %w", err)
	}
	out := make(map[uuid.UUID]RuleMeta, len(rows))
	for _, r := range rows {
		out[uuid.UUID(r.ID.Bytes)] = RuleMeta{Title: r.Title, OwnerTeam: uuidPtr(r.OwnerTeamID)}
	}
	return out, nil
}

// UpsertIncidents writes incs (a new id inserts; an existing one updates everything but its
// number, title and owner team), then members, then merged (#693 §4.3): the incidents a fold merged,
// written last, so the guard, which freezes a merged incident and its members, lets the merge's
// member rows through. incs holds every changed incident, merged ones included with their merge
// cleared (a new one is the foreign key of its members).
func (t *OrgTx) UpsertIncidents(ctx context.Context, incs []IncidentRow, members []IncidentMemberRow, merged []IncidentRow) error {
	if err := t.upsertIncidents(ctx, incs); err != nil {
		return err
	}
	if len(members) > 0 {
		p := dbgen.UpsertIncidentMembersParams{OrgID: pgUUID(t.org)}
		for _, m := range members {
			p.IncidentIds = append(p.IncidentIds, pgUUID(m.Incident))
			p.RuleIds = append(p.RuleIds, pgUUID(m.Rule))
			p.LabelsHashes = append(p.LabelsHashes, m.LabelsHash[:])
			p.EntityKeys = append(p.EntityKeys, m.Entity)
			p.JoinedAts = append(p.JoinedAts, stamp(m.JoinedAt))
			p.LastEnterAts = append(p.LastEnterAts, stamp(m.LastEnterAt))
			p.Actives = append(p.Actives, m.Active)
			p.LeftAts = append(p.LeftAts, nullStamp(m.LeftAt))
			role := m.Role
			if role == "" {
				role = RoleNone
			}
			p.Roles = append(p.Roles, string(role))
		}
		if err := t.q.UpsertIncidentMembers(ctx, p); err != nil {
			return fmt.Errorf("store: upsert incident members: %w", err)
		}
	}
	return t.upsertIncidents(ctx, merged)
}

func (t *OrgTx) upsertIncidents(ctx context.Context, incs []IncidentRow) error {
	if len(incs) == 0 {
		return nil
	}
	p := dbgen.UpsertIncidentsParams{OrgID: pgUUID(t.org)}
	for _, c := range incs {
		p.Ids = append(p.Ids, pgUUID(c.ID))
		p.Numbers = append(p.Numbers, c.Number)
		p.Titles = append(p.Titles, c.Title)
		p.Severities = append(p.Severities, c.Severity)
		p.Statuses = append(p.Statuses, string(c.Status))
		p.OwnerTeamIds = append(p.OwnerTeamIds, nullUUIDPtr(c.OwnerTeam))
		p.OpenedAts = append(p.OpenedAts, stamp(c.OpenedAt))
		p.LastOnsetAts = append(p.LastOnsetAts, stamp(c.LastOnsetAt))
		p.LastActivityAts = append(p.LastActivityAts, stamp(c.LastActivityAt))
		p.ResolvedAts = append(p.ResolvedAts, nullStamp(c.ResolvedAt))
		p.MergedIntos = append(p.MergedIntos, nullUUIDPtr(c.MergedInto))
		unit, entity, explained, at := "", "", "", (*time.Time)(nil)
		if o := c.Origin; o != nil {
			ex := o.Explained
			if ex == nil {
				ex = []string{}
			}
			b, err := json.Marshal(ex)
			if err != nil {
				return fmt.Errorf("store: upsert incidents: origin: %w", err)
			}
			oat := o.At
			unit, entity, explained, at = o.Unit, o.Entity, string(b), &oat
		}
		p.OriginUnits = append(p.OriginUnits, unit)
		p.OriginEntities = append(p.OriginEntities, entity)
		p.OriginExplaineds = append(p.OriginExplaineds, explained)
		p.OriginAts = append(p.OriginAts, nullStamp(at))
	}
	if err := t.q.UpsertIncidents(ctx, p); err != nil {
		return fmt.Errorf("store: upsert incidents: %w", err)
	}
	return nil
}

// RepointMerged makes every incident merged into from name into (a merge's path compression,
// #693).
func (t *OrgTx) RepointMerged(ctx context.Context, from, into uuid.UUID) error {
	if err := t.q.RepointMerged(ctx, dbgen.RepointMergedParams{OrgID: pgUUID(t.org), FromID: pgUUID(from), IntoID: pgUUID(into)}); err != nil {
		return fmt.Errorf("store: repoint merged: %w", err)
	}
	return nil
}

// InsertOriginResult writes a stage-1 result for incident (T15, #706; the caller validates it with
// incidents.ValidateOrigin) and returns its id: unit "" is a clear (no entity, nothing explained),
// entity "" none, onset the origin episode's start (nil: not checked at fold), createdAt its
// creation (nil: the Postgres clock).
func (t *OrgTx) InsertOriginResult(ctx context.Context, incident uuid.UUID, unit, entity string, explained []string, onset,
	createdAt *time.Time) (int64, error) {
	if explained == nil {
		explained = []string{}
	}
	id, err := t.q.InsertOriginResult(ctx, dbgen.InsertOriginResultParams{OrgID: pgUUID(t.org), IncidentID: pgUUID(incident), Unit: unit,
		EntityKey: entity, Explained: explained, Onset: nullStamp(onset), CreatedAt: nullStamp(createdAt)})
	if err != nil {
		return 0, fmt.Errorf("store: insert origin result: %w", err)
	}
	return id, nil
}

// OriginResults reads at most limit stage-1 results in id order.
func (t *OrgTx) OriginResults(ctx context.Context, limit int) ([]OriginResult, error) {
	rows, err := t.q.OriginResults(ctx, dbgen.OriginResultsParams{OrgID: pgUUID(t.org), Lim: int32(min(max(limit, 1), 1<<20))}) // #nosec G115 -- bounded
	if err != nil {
		return nil, fmt.Errorf("store: origin results: %w", err)
	}
	out := make([]OriginResult, 0, len(rows))
	for _, r := range rows {
		out = append(out, OriginResult{ID: r.ID, Incident: uuid.UUID(r.IncidentID.Bytes), Unit: r.Unit, Entity: r.EntityKey, Explained: r.Explained,
			CreatedAt: r.CreatedAt.Time, At: stampPtr(r.At), Onset: stampPtr(r.Onset)})
	}
	return out, nil
}

// StampOriginResults sets the event time ats[i] of each unstamped result ids[i].
func (t *OrgTx) StampOriginResults(ctx context.Context, ids []int64, ats []time.Time) error {
	if len(ids) == 0 {
		return nil
	}
	p := dbgen.StampOriginResultsParams{OrgID: pgUUID(t.org), Ids: ids}
	for _, a := range ats {
		p.Ats = append(p.Ats, stamp(a))
	}
	if err := t.q.StampOriginResults(ctx, p); err != nil {
		return fmt.Errorf("store: stamp origin results: %w", err)
	}
	return nil
}

// DeleteOriginResults deletes the results ids (folded, or dropped as invalid).
func (t *OrgTx) DeleteOriginResults(ctx context.Context, ids []int64) error {
	if len(ids) == 0 {
		return nil
	}
	if err := t.q.DeleteOriginResults(ctx, dbgen.DeleteOriginResultsParams{OrgID: pgUUID(t.org), Ids: ids}); err != nil {
		return fmt.Errorf("store: delete origin results: %w", err)
	}
	return nil
}

// DeleteAllOriginResults deletes every result of the organisation (the recovery).
func (t *OrgTx) DeleteAllOriginResults(ctx context.Context) error {
	if err := t.q.DeleteAllOriginResults(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: delete all origin results: %w", err)
	}
	return nil
}

// ClearIncidentAcks clears the ack of the incidents ids (the grouper's reopens, #695).
func (t *OrgTx) ClearIncidentAcks(ctx context.Context, ids []uuid.UUID) error {
	if len(ids) == 0 {
		return nil
	}
	if err := t.q.ClearIncidentAcks(ctx, dbgen.ClearIncidentAcksParams{OrgID: pgUUID(t.org), Ids: pgUUIDs(ids)}); err != nil {
		return fmt.Errorf("store: clear incident acks: %w", err)
	}
	return nil
}

// GrouperHealth reads failed_at and gap_until (both nil without a grouper row).
func (t *OrgTx) GrouperHealth(ctx context.Context) (GrouperHealth, error) {
	rows, err := t.q.GrouperHealth(ctx, pgUUID(t.org))
	if err != nil {
		return GrouperHealth{}, fmt.Errorf("store: grouper health: %w", err)
	}
	if len(rows) == 0 {
		return GrouperHealth{}, nil
	}
	return GrouperHealth{FailedAt: stampPtr(rows[0].FailedAt), GapUntil: stampPtr(rows[0].GapUntil)}, nil
}

// IncidentHistory reads at most limit incidents with a member on one of entities overlapping
// [from, to] (inclusive), in start order.
func (t *OrgTx) IncidentHistory(ctx context.Context, entities []string, from, to time.Time, limit int) ([]IncidentHistoryRow, error) {
	rows, err := t.q.IncidentHistory(ctx, dbgen.IncidentHistoryParams{OrgID: pgUUID(t.org), Entities: entities, FromAt: stamp(from), ToAt: stamp(to),
		Lim: int32(min(max(limit, 1), 1<<20))}) // #nosec G115 -- bounded
	if err != nil {
		return nil, fmt.Errorf("store: incident history: %w", err)
	}
	out := make([]IncidentHistoryRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, IncidentHistoryRow{ID: uuid.UUID(r.ID.Bytes), Number: r.Number, OpenedAt: r.OpenedAt.Time, ResolvedAt: stampPtr(r.ResolvedAt),
			Entities: r.Entities})
	}
	return out, nil
}

// GrouperLag is the age in seconds of the oldest transition event above the grouper's cursor, on
// the Postgres clock (0 for none).
func (t *OrgTx) GrouperLag(ctx context.Context) (float64, error) {
	v, err := t.q.GrouperLag(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: grouper lag: %w", err)
	}
	return v, nil
}

// MarkGrouperFailed waits for the grouper's visit in flight, then marks the grouper failed at the
// Postgres time when a consumed transition event above its cursor was consumed more than hardCap
// before it (#678 §4.4). testNow replaces the Postgres time in tests only (nil in production). It
// reports whether it marked it; the row stays locked to COMMIT.
func (t *OrgTx) MarkGrouperFailed(ctx context.Context, testNow *time.Time, hardCap time.Duration) (bool, error) {
	if err := t.q.LockGrouperState(ctx, pgUUID(t.org)); err != nil {
		return false, fmt.Errorf("store: lock grouper state: %w", err)
	}
	n, err := t.q.MarkGrouperFailed(ctx, dbgen.MarkGrouperFailedParams{OrgID: pgUUID(t.org), TestNow: nullStamp(testNow), CapS: int64(hardCap / time.Second)})
	if err != nil {
		return false, fmt.Errorf("store: mark grouper failed: %w", err)
	}
	return n > 0, nil
}

// DBNow is the transaction's Postgres time (now()); testNow replaces it in tests only (nil in
// production).
func (t *OrgTx) DBNow(ctx context.Context, testNow *time.Time) (time.Time, error) {
	v, err := t.q.DBNow(ctx, nullStamp(testNow))
	if err != nil {
		return time.Time{}, fmt.Errorf("store: now: %w", err)
	}
	return v.Time, nil
}

// TransitionStamp is the incident a folded state transition touched (#694 §4.2).
type TransitionStamp struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	At         time.Time
	Incident   uuid.UUID
}

// StampTransitions stamps each unstamped state transition (rule, labels hash, at) with its
// incident; a row already stamped is kept.
func (t *OrgTx) StampTransitions(ctx context.Context, stamps []TransitionStamp) error {
	if len(stamps) == 0 {
		return nil
	}
	p := dbgen.StampTransitionsParams{OrgID: pgUUID(t.org)}
	for _, s := range stamps {
		p.RuleIds = append(p.RuleIds, pgUUID(s.Rule))
		p.LabelsHashes = append(p.LabelsHashes, s.LabelsHash[:])
		p.Ats = append(p.Ats, stamp(s.At))
		p.Incs = append(p.Incs, pgUUID(s.Incident))
	}
	if err := t.q.StampTransitions(ctx, p); err != nil {
		return fmt.Errorf("store: stamp transitions: %w", err)
	}
	return nil
}

// InstanceIncident is an instance's incident mapping: the incident to set, or the incident to
// clear where the instance still names it.
type InstanceIncident struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	Incident   uuid.UUID
}

func instanceParams(ms []InstanceIncident) ([]pgtype.UUID, [][]byte, []pgtype.UUID) {
	rules := make([]pgtype.UUID, 0, len(ms))
	hashes := make([][]byte, 0, len(ms))
	incs := make([]pgtype.UUID, 0, len(ms))
	for _, m := range ms {
		rules = append(rules, pgUUID(m.Rule))
		hashes = append(hashes, m.LabelsHash[:])
		incs = append(incs, pgUUID(m.Incident))
	}
	return rules, hashes, incs
}

// ClearInstanceIncidents clears alert_instances.incident_id where it still names the incident
// each member left.
func (t *OrgTx) ClearInstanceIncidents(ctx context.Context, ms []InstanceIncident) error {
	if len(ms) == 0 {
		return nil
	}
	rules, hashes, incs := instanceParams(ms)
	if err := t.q.ClearInstanceIncidents(ctx, dbgen.ClearInstanceIncidentsParams{OrgID: pgUUID(t.org), RuleIds: rules, LabelsHashes: hashes,
		Incs: incs}); err != nil {
		return fmt.Errorf("store: clear instance incidents: %w", err)
	}
	return nil
}

// SetInstanceIncidents sets alert_instances.incident_id to the incident each active member is in.
func (t *OrgTx) SetInstanceIncidents(ctx context.Context, ms []InstanceIncident) error {
	if len(ms) == 0 {
		return nil
	}
	rules, hashes, incs := instanceParams(ms)
	if err := t.q.SetInstanceIncidents(ctx, dbgen.SetInstanceIncidentsParams{OrgID: pgUUID(t.org), RuleIds: rules, LabelsHashes: hashes,
		Incs: incs}); err != nil {
		return fmt.Errorf("store: set instance incidents: %w", err)
	}
	return nil
}

// GrouperFrontier is the frontier the grouper persisted (nil: none), the evaluator's floor.
func (t *OrgTx) GrouperFrontier(ctx context.Context) (*time.Time, error) {
	rows, err := t.q.GrouperFrontier(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: grouper frontier: %w", err)
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return stampPtr(rows[0]), nil
}
