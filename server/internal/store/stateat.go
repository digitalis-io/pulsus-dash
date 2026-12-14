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

// The state of the alert instances at a past time (#666, T11 §5.3): the rules as their heads were
// then, the replay coverage, the window scan and the opening rows. Each runs in the read's
// organisation-bound READ ONLY snapshot.

// RuleAt is a rule visible at a time: its creation (version 1's time) and the owner team and
// severity of its head then.
type RuleAt struct {
	ID        uuid.UUID
	UID       string
	CreatedAt time.Time
	OwnerTeam string
	Severity  string
	// Unresolved is a rule restored (by the previous release) after t with no recorded deletion:
	// whether it was deleted at t is unknown.
	Unresolved bool
}

// StateAtFloor is the oldest time whose history a state-at read can prove: the later of the
// alert_history and eval_health floors the transaction is bound to (nil: neither is bound).
func (t *OrgTx) StateAtFloor(ctx context.Context) (*time.Time, error) {
	f, err := t.q.StateAtFloor(ctx)
	if err != nil {
		return nil, fmt.Errorf("store: state-at floor: %w", err)
	}
	return tsPtr(f), nil
}

// RulesAt lists the rules created at or before at and not deleted then (every rule, or those of
// uids), in id order, with their head at at.
func (t *OrgTx) RulesAt(ctx context.Context, at time.Time, uids []string) ([]RuleAt, error) {
	if uids == nil {
		uids = []string{}
	}
	rows, err := t.q.RulesAt(ctx, dbgen.RulesAtParams{T: stamp(at), OrgID: pgUUID(t.org), Uids: uids})
	if err != nil {
		return nil, fmt.Errorf("store: rules at: %w", err)
	}
	out := make([]RuleAt, len(rows))
	for i, r := range rows {
		out[i] = RuleAt{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, CreatedAt: r.CreatedAt.Time, OwnerTeam: r.OwnerTeam, Severity: r.Severity,
			Unresolved: r.Unresolved}
	}
	return out, nil
}

// ReplayCoverage is the organisation's coverage start (nil: none) and the longest run of [lo, at]
// no recorded replay hour covers.
func (t *OrgTx) ReplayCoverage(ctx context.Context, lo, at time.Time) (*time.Time, time.Duration, error) {
	r, err := t.q.ReplayCoverage(ctx, dbgen.ReplayCoverageParams{OrgID: pgUUID(t.org), Lo: stamp(lo), T: stamp(at)})
	if err != nil {
		return nil, 0, fmt.Errorf("store: replay coverage: %w", err)
	}
	return tsPtr(r.Since), time.Duration(r.LongestS * float64(time.Second)), nil
}

// RuleEvalGaps reports whether any of the rules has a run over maxGap in [greatest(lo, its
// creation), at] without an evaluated hour.
func (t *OrgTx) RuleEvalGaps(ctx context.Context, rules []uuid.UUID, lo, at time.Time, maxGap time.Duration) (bool, error) {
	gap, err := t.q.RuleEvalGaps(ctx, dbgen.RuleEvalGapsParams{OrgID: pgUUID(t.org), Ids: pgUUIDs(rules), Lo: stamp(lo), T: stamp(at),
		MaxGapS: maxGap.Seconds()})
	if err != nil {
		return false, fmt.Errorf("store: rule evaluation gaps: %w", err)
	}
	return gap, nil
}

// The sources of a state-at window row.
const (
	SrcTransition int32 = 0
	SrcCarry      int32 = 1
)

// WindowRow is one row of the state-at window scan: an evaluator or human transition (Src 0) or a
// carry (Src 1), with what the read needs to choose the opening row and the ack evidence.
type WindowRow struct {
	Src        int32
	Key        core.InstanceKey
	At         time.Time
	ID         uuid.UUID
	Human      bool
	State      string
	FromSince  *time.Time // a transition's
	StateSince *time.Time // nil on a transition the previous release wrote
	Flags      int16      // flags_after of a transition, flags of a carry
	ActorID    *uuid.UUID // a human transition's
	AckedBy    *uuid.UUID // a carry's
	AckedAt    *time.Time // a carry's
}

// stateAtWindowSQL streams the rows of the rules in [lo, at] of the transitions and the carries
// (alert_transitions_rule, alert_transition_carries_rule): not a sqlc statement, as sqlc's :many
// would hold every row in memory.
const stateAtWindowSQL = `SELECT 0 AS src, rule_id, labels_hash, at, id, actor_kind IS NOT NULL, to_state, from_since, state_since,
  flags_after, actor_id, NULL::uuid, NULL::timestamptz
FROM alert_transitions WHERE org_id = $1 AND rule_id = ANY($2::uuid[]) AND at >= $3 AND at <= $4
UNION ALL
SELECT 1, rule_id, labels_hash, at, id, false, state, NULL::timestamptz, state_since, flags, NULL::uuid, acked_by, acked_at
FROM alert_transition_carries WHERE org_id = $1 AND rule_id = ANY($2::uuid[]) AND at >= $3 AND at <= $4`

// StateAtWindow streams the rules' window rows of [lo, at] to fn in no particular order; fn may stop
// the read by returning an error.
func (t *OrgTx) StateAtWindow(ctx context.Context, rules []uuid.UUID, lo, at time.Time, fn func(WindowRow) error) error {
	rows, err := t.tx.Query(ctx, stateAtWindowSQL, pgUUID(t.org), pgUUIDs(rules), lo, at)
	if err != nil {
		return fmt.Errorf("store: state-at window: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var r WindowRow
		var rule, id, actor, ackedBy pgtype.UUID
		var lh []byte
		var fromSince, since, ackedAt pgtype.Timestamptz
		if err := rows.Scan(&r.Src, &rule, &lh, &r.At, &id, &r.Human, &r.State, &fromSince, &since, &r.Flags, &actor, &ackedBy, &ackedAt); err != nil {
			return fmt.Errorf("store: state-at window: %w", err)
		}
		r.Key.Rule, r.ID = uuid.UUID(rule.Bytes), uuid.UUID(id.Bytes)
		copy(r.Key.LabelsHash[:], lh)
		r.FromSince, r.StateSince, r.AckedAt = tsPtr(fromSince), tsPtr(since), tsPtr(ackedAt)
		r.ActorID, r.AckedBy = uuidPtr(actor), uuidPtr(ackedBy)
		if err := fn(r); err != nil {
			return err
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("store: state-at window: %w", err)
	}
	return nil
}

// OpeningRef names an opening row: its source, instance, time and id.
type OpeningRef struct {
	Src int32
	Key core.InstanceKey
	At  time.Time
	ID  uuid.UUID
}

// OpeningRow is an opening row's values: the instance as that tick (or carry) wrote it.
type OpeningRow struct {
	Src                           int32
	Key                           core.InstanceKey
	State                         string
	Flags                         int16
	DataStatus                    string
	StateSince                    *time.Time
	ActiveAt, FiredAt, ResolvedAt *time.Time
	Labels                        []byte
	EntityID                      *uuid.UUID
}

// StateAtOpening reads the opening rows refs name, in (rule id, labels_hash) order.
func (t *OrgTx) StateAtOpening(ctx context.Context, refs []OpeningRef) ([]OpeningRow, error) {
	if len(refs) == 0 {
		return nil, nil
	}
	p := dbgen.StateAtOpeningParams{OrgID: pgUUID(t.org)}
	for _, r := range refs {
		p.Srcs = append(p.Srcs, r.Src)
		p.RuleIds = append(p.RuleIds, pgUUID(r.Key.Rule))
		p.Hashes = append(p.Hashes, append([]byte{}, r.Key.LabelsHash[:]...))
		p.Ats = append(p.Ats, stamp(r.At))
		p.Ids = append(p.Ids, pgUUID(r.ID))
	}
	rows, err := t.q.StateAtOpening(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: state-at opening rows: %w", err)
	}
	out := make([]OpeningRow, len(rows))
	for i, r := range rows {
		o := OpeningRow{Src: r.Src, Key: core.InstanceKey{Rule: uuid.UUID(r.RuleID.Bytes)}, State: r.State, Flags: r.Flags, DataStatus: r.DataStatus,
			StateSince: tsPtr(r.StateSince), ActiveAt: tsPtr(r.ActiveAt), FiredAt: tsPtr(r.FiredAt), ResolvedAt: tsPtr(r.ResolvedAt), Labels: r.Labels,
			EntityID: uuidPtr(r.EntityID)}
		copy(o.Key.LabelsHash[:], r.LabelsHash)
		out[i] = o
	}
	return out, nil
}

// PruneReplayHours deletes the organisation's replay hours older than its alert history floor less
// 3 days and returns how many; the coverage start is kept.
func (t *OrgTx) PruneReplayHours(ctx context.Context) (int64, error) {
	n, err := t.q.PruneReplayHours(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: prune replay hours: %w", err)
	}
	return n, nil
}
