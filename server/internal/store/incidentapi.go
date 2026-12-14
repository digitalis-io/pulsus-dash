package store

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The incident API's store (#695 part 1, T16 §4.15, §5.1, T11 §4.5): the history service's reads
// in its organisation-bound snapshot, and its human writes (ack, unack, resolve) in an
// organisation-bound transaction. Every statement names org_id (T11-002).

// IncidentRef is an incident's id and number.
type IncidentRef struct {
	ID     uuid.UUID
	Number int64
}

// IncidentHead is what the API reads of an incidents row: its status (stored), the human resolve
// and the ack columns, and its merge (#693): MergedInto, and the number of the incident it merged
// into (IncidentByNumber only; 0 otherwise). Nothing else stored is shown (the API derives it from
// the members).
type IncidentHead struct {
	ID               uuid.UUID
	Number           int64
	Status           IncidentStatus
	ResolvedBy       *uuid.UUID
	AckedAt          *time.Time
	AckedBy          *uuid.UUID
	UnackedAt        *time.Time
	MergedInto       *uuid.UUID
	MergedIntoNumber int64
}

// IncidentPageFilter is one batch of the list's scan: the readable rules (the zero value lists
// nothing), stored-open incidents only when OpenOnly, the incidents below number Before, at most
// Limit.
type IncidentPageFilter struct {
	Readable core.RuleSet
	OpenOnly bool
	Before   int64
	Limit    int
}

// LaneTransition is one row of a member's lane: Ord is the member's index + 1; Before marks the
// newest state row before the window.
type LaneTransition struct {
	Ord        int
	At         time.Time
	Kind       string
	ToState    string
	FlagsAfter int16
	Before     bool
}

// LaneNotification is one notification of a member's lane (Ord its index + 1).
type LaneNotification struct {
	Ord                              int
	At                               time.Time
	SentAs, IntegrationKind, Outcome string
}

func incidentRefs(ids []pgtype.UUID, numbers []int64) []IncidentRef {
	out := make([]IncidentRef, len(ids))
	for i := range ids {
		out[i] = IncidentRef{ID: uuid.UUID(ids[i].Bytes), Number: numbers[i]}
	}
	return out
}

// IncidentPage reads one batch of the list's scan (IncidentPage), number descending.
func (t *OrgTx) IncidentPage(ctx context.Context, f IncidentPageFilter) ([]IncidentRef, error) {
	all, ids, teams, err := readSet(f.Readable)
	if err != nil {
		return nil, err
	}
	rows, err := t.q.IncidentPage(ctx, dbgen.IncidentPageParams{OrgID: pgUUID(t.org), Before: f.Before, OpenOnly: f.OpenOnly, ReadAll: all,
		ReadIds: ids, ReadTeams: teams, Lim: limit32(f.Limit)})
	if err != nil {
		return nil, fmt.Errorf("store: incident page: %w", err)
	}
	out := make([]IncidentRef, 0, len(rows))
	for _, r := range rows {
		out = append(out, IncidentRef{ID: uuid.UUID(r.ID.Bytes), Number: r.Number})
	}
	return out, nil
}

// IncidentOpenPage reads at most limit stored-open incidents below number before, number
// descending.
func (t *OrgTx) IncidentOpenPage(ctx context.Context, before int64, limit int) ([]IncidentRef, error) {
	rows, err := t.q.IncidentOpenPage(ctx, dbgen.IncidentOpenPageParams{OrgID: pgUUID(t.org), Before: before, Lim: limit32(limit)})
	if err != nil {
		return nil, fmt.Errorf("store: incident open page: %w", err)
	}
	ids, numbers := make([]pgtype.UUID, len(rows)), make([]int64, len(rows))
	for i, r := range rows {
		ids[i], numbers[i] = r.ID, r.Number
	}
	return incidentRefs(ids, numbers), nil
}

// IncidentsOfRule reads at most limit stored-open incidents with a member of rule, below number
// before, number descending.
func (t *OrgTx) IncidentsOfRule(ctx context.Context, rule uuid.UUID, before int64, limit int) ([]IncidentRef, error) {
	rows, err := t.q.IncidentsOfRule(ctx, dbgen.IncidentsOfRuleParams{OrgID: pgUUID(t.org), Before: before, RuleID: pgUUID(rule), Lim: limit32(limit)})
	if err != nil {
		return nil, fmt.Errorf("store: incidents of rule: %w", err)
	}
	ids, numbers := make([]pgtype.UUID, len(rows)), make([]int64, len(rows))
	for i, r := range rows {
		ids[i], numbers[i] = r.ID, r.Number
	}
	return incidentRefs(ids, numbers), nil
}

func incidentHead(id pgtype.UUID, number int64, status string, resolvedBy pgtype.UUID, ackedAt pgtype.Timestamptz, ackedBy pgtype.UUID,
	unackedAt pgtype.Timestamptz) IncidentHead {
	return IncidentHead{ID: uuid.UUID(id.Bytes), Number: number, Status: IncidentStatus(status), ResolvedBy: uuidPtr(resolvedBy),
		AckedAt: stampPtr(ackedAt), AckedBy: uuidPtr(ackedBy), UnackedAt: stampPtr(unackedAt)}
}

func mergedHead(h IncidentHead, mergedInto pgtype.UUID, mergedNumber int64) IncidentHead {
	h.MergedInto, h.MergedIntoNumber = uuidPtr(mergedInto), mergedNumber
	return h
}

// IncidentsByID reads the incidents ids (an unknown id is absent).
func (t *OrgTx) IncidentsByID(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]IncidentHead, error) {
	out := make(map[uuid.UUID]IncidentHead, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := t.q.IncidentsByID(ctx, dbgen.IncidentsByIDParams{OrgID: pgUUID(t.org), Ids: pgUUIDs(ids)})
	if err != nil {
		return nil, fmt.Errorf("store: incidents by id: %w", err)
	}
	for _, r := range rows {
		h := mergedHead(incidentHead(r.ID, r.Number, r.Status, r.ResolvedBy, r.AckedAt, r.AckedBy, r.UnackedAt), r.MergedInto, 0)
		out[h.ID] = h
	}
	return out, nil
}

// IncidentByNumber reads incident number n, locked to COMMIT when lock is set; core.ErrNotFound
// when the organisation has none. The unlocked read also has the number of the incident it merged
// into (#693).
func (t *OrgTx) IncidentByNumber(ctx context.Context, n int64, lock bool) (IncidentHead, error) {
	if lock {
		rows, err := t.q.IncidentByNumberForUpdate(ctx, dbgen.IncidentByNumberForUpdateParams{OrgID: pgUUID(t.org), Number: n})
		if err != nil {
			return IncidentHead{}, fmt.Errorf("store: incident by number: %w", err)
		}
		if len(rows) == 0 {
			return IncidentHead{}, core.ErrNotFound
		}
		r := rows[0]
		return mergedHead(incidentHead(r.ID, r.Number, r.Status, r.ResolvedBy, r.AckedAt, r.AckedBy, r.UnackedAt), r.MergedInto, 0), nil
	}
	rows, err := t.q.IncidentByNumber(ctx, dbgen.IncidentByNumberParams{OrgID: pgUUID(t.org), Number: n})
	if err != nil {
		return IncidentHead{}, fmt.Errorf("store: incident by number: %w", err)
	}
	if len(rows) == 0 {
		return IncidentHead{}, core.ErrNotFound
	}
	r := rows[0]
	return mergedHead(incidentHead(r.ID, r.Number, r.Status, r.ResolvedBy, r.AckedAt, r.AckedBy, r.UnackedAt), r.MergedInto, r.MergedIntoNumber), nil
}

// IncidentFactMembers reads every member of the incidents ids with its rule and its instance, in
// (incident, joined_at, rule, labels_hash) order.
func (t *OrgTx) IncidentFactMembers(ctx context.Context, ids []uuid.UUID) ([]IncidentFactMember, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := t.q.IncidentFactMembers(ctx, dbgen.IncidentFactMembersParams{OrgID: pgUUID(t.org), Ids: pgUUIDs(ids)})
	if err != nil {
		return nil, fmt.Errorf("store: incident members: %w", err)
	}
	out := make([]IncidentFactMember, 0, len(rows))
	for _, r := range rows {
		rule := uuid.UUID(r.RuleID.Bytes)
		var labels []byte
		if r.Labels != "" {
			labels = []byte(r.Labels)
		}
		out = append(out, IncidentFactMember{Incident: uuid.UUID(r.IncidentID.Bytes), Rule: rule, LabelsHash: hash8(r.LabelsHash), Entity: r.Entity,
			JoinedAt: r.JoinedAt.Time.UTC(), LastEnterAt: r.LastEnterAt.Time.UTC(), Active: r.Active, LeftAt: tsPtr(r.LeftAt), Sticky: r.Sticky, Role: MemberRole(r.Role),
			RuleUID: r.Uid, RuleTitle: r.Title, RuleTeam: uuidPtr(r.OwnerTeamID), Severity: r.Severity,
			Authz: core.RuleAuthzRef{ID: rule, UID: r.Uid, OwnerTeam: r.SpecTeam, Deleted: r.Deleted}, State: r.State, Labels: labels})
	}
	return out, nil
}

func laneParams(keys []core.InstanceKey) ([]pgtype.UUID, [][]byte) {
	rules := make([]pgtype.UUID, len(keys))
	hashes := make([][]byte, len(keys))
	for i, k := range keys {
		lh := k.LabelsHash
		rules[i], hashes[i] = pgUUID(k.Rule), lh[:]
	}
	return rules, hashes
}

// IncidentLaneTransitions reads the lanes' transitions of keys over [from, to): per key, its
// newest state row before from, then at most 501 state rows and human ack rows in the window.
func (t *OrgTx) IncidentLaneTransitions(ctx context.Context, keys []core.InstanceKey, from, to time.Time) ([]LaneTransition, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	rules, hashes := laneParams(keys)
	rows, err := t.q.IncidentLaneTransitions(ctx, dbgen.IncidentLaneTransitionsParams{RuleIds: rules, LabelsHashes: hashes, OrgID: pgUUID(t.org),
		FromAt: stamp(from), ToAt: stamp(to)})
	if err != nil {
		return nil, fmt.Errorf("store: incident lane transitions: %w", err)
	}
	out := make([]LaneTransition, 0, len(rows))
	for _, r := range rows {
		out = append(out, LaneTransition{Ord: int(r.Ord), At: r.At.Time.UTC(), Kind: r.Kind, ToState: r.ToState, FlagsAfter: r.FlagsAfter, Before: r.Before})
	}
	return out, nil
}

// IncidentLaneNotifications reads at most 201 notifications per key over [from, to).
func (t *OrgTx) IncidentLaneNotifications(ctx context.Context, keys []core.InstanceKey, from, to time.Time) ([]LaneNotification, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	rules, hashes := laneParams(keys)
	rows, err := t.q.IncidentLaneNotifications(ctx, dbgen.IncidentLaneNotificationsParams{RuleIds: rules, LabelsHashes: hashes, OrgID: pgUUID(t.org),
		FromAt: stamp(from), ToAt: stamp(to)})
	if err != nil {
		return nil, fmt.Errorf("store: incident lane notifications: %w", err)
	}
	out := make([]LaneNotification, 0, len(rows))
	for _, r := range rows {
		out = append(out, LaneNotification{Ord: int(r.Ord), At: r.At.Time.UTC(), SentAs: r.SentAs, IntegrationKind: r.IntegrationKind, Outcome: r.Outcome})
	}
	return out, nil
}

// GrouperStateShare takes the grouper's state row FOR SHARE (waiting for a visit in flight); false
// when the organisation has no grouper row.
func (t *OrgTx) GrouperStateShare(ctx context.Context) (bool, error) {
	rows, err := t.q.GrouperStateShare(ctx, pgUUID(t.org))
	if err != nil {
		return false, fmt.Errorf("store: grouper state share: %w", err)
	}
	return len(rows) > 0, nil
}

// AckIncident sets the incident's ack to (at, actor).
func (t *OrgTx) AckIncident(ctx context.Context, id uuid.UUID, at time.Time, actor uuid.UUID) error {
	if err := t.q.AckIncident(ctx, dbgen.AckIncidentParams{At: stamp(at), Actor: pgUUID(actor), OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: ack incident: %w", err)
	}
	return nil
}

// UnackIncident clears the incident's ack and records the unack at at.
func (t *OrgTx) UnackIncident(ctx context.Context, id uuid.UUID, at time.Time) error {
	if err := t.q.UnackIncident(ctx, dbgen.UnackIncidentParams{At: stamp(at), OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: unack incident: %w", err)
	}
	return nil
}

// LeaveIncidentMembers ends every active member of the incident at at and returns them (as
// instance mappings to clear).
func (t *OrgTx) LeaveIncidentMembers(ctx context.Context, id uuid.UUID, at time.Time) ([]InstanceIncident, error) {
	rows, err := t.q.LeaveIncidentMembers(ctx, dbgen.LeaveIncidentMembersParams{At: stamp(at), OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if err != nil {
		return nil, fmt.Errorf("store: leave incident members: %w", err)
	}
	out := make([]InstanceIncident, 0, len(rows))
	for _, r := range rows {
		out = append(out, InstanceIncident{Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash), Incident: id})
	}
	return out, nil
}

// ResolveIncident resolves the incident at at by actor.
func (t *OrgTx) ResolveIncident(ctx context.Context, id uuid.UUID, at time.Time, actor uuid.UUID) error {
	if err := t.q.ResolveIncident(ctx, dbgen.ResolveIncidentParams{At: stamp(at), Actor: pgUUID(actor), OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: resolve incident: %w", err)
	}
	return nil
}
