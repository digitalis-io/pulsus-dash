package store

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The evaluator's statements (#569, T11 §4.6, §4.13.1). Each runs in the caller's
// organisation-bound (and, for writes, fenced) transaction; Db.RulesForEval (db.go) is the one read
// outside an organisation.

// RuleSpecsAt reads the specs of the given rule versions of the organisation; a version that is
// not found is left out.
func (t *OrgTx) RuleSpecsAt(ctx context.Context, refs []core.EvalRuleRef) ([]core.RuleVersion, error) {
	if len(refs) == 0 {
		return nil, nil
	}
	ids, vers := make([]pgtype.UUID, len(refs)), make([]int64, len(refs))
	for i, r := range refs {
		ids[i], vers[i] = pgUUID(r.ID), r.Version
	}
	rows, err := t.q.RuleSpecsAt(ctx, dbgen.RuleSpecsAtParams{Ids: ids, Vers: vers, OrgID: pgUUID(t.org)})
	if err != nil {
		return nil, fmt.Errorf("store: rule specs: %w", err)
	}
	out := make([]core.RuleVersion, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.RuleVersion{RuleID: uuid.UUID(r.RuleID.Bytes), RuleVersionInfo: core.RuleVersionInfo{Version: r.Version},
			SchemaVersion: r.SchemaVersion, Spec: r.Spec})
	}
	return out, nil
}

// RuleTickState reads what a tick has to know of its rule now (#616, #682): a deleted rule
// is not paused (its epoch is read); a missing one is all zero.
func (t *OrgTx) RuleTickState(ctx context.Context, id uuid.UUID) (core.RuleTick, error) {
	r, err := t.q.RuleTickState(ctx, dbgen.RuleTickStateParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if err != nil {
		return core.RuleTick{}, fmt.Errorf("store: rule tick state: %w", err)
	}
	return core.RuleTick{Paused: r.Paused, Epoch: r.Epoch, Fresh: r.Fresh, Back: time.Duration(max(r.BackMs, 0)) * time.Millisecond}, nil
}

// RuleEvalMarks reads last_eval_at of the given rules; a rule never evaluated is left out.
func (t *OrgTx) RuleEvalMarks(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]time.Time, error) {
	rows, err := t.q.RuleEvalMarks(ctx, dbgen.RuleEvalMarksParams{OrgID: pgUUID(t.org), Ids: uuids(ids)})
	if err != nil {
		return nil, fmt.Errorf("store: rule eval marks: %w", err)
	}
	out := make(map[uuid.UUID]time.Time, len(rows))
	for _, r := range rows {
		if r.LastEvalAt.Valid {
			out[uuid.UUID(r.ID.Bytes)] = r.LastEvalAt.Time
		}
	}
	return out, nil
}

// instancesSQL streams the evaluator's columns of the organisation's instances: of the rules $3
// when $2, else all. It is not a sqlc statement: sqlc's :many would hold every row in memory.
const instancesSQL = `SELECT rule_id, labels_hash, is_placeholder, labels, series_labels, eval_state, history_since, idle_since,
  coalesce(history_version, 0), carry_since
FROM alert_instances WHERE org_id = $1 AND (NOT $2::boolean OR rule_id = ANY($3::uuid[]))`

// Instances streams the instances of the given rules (nil: all) to fn, which may stop the read by
// returning an error.
func (t *OrgTx) Instances(ctx context.Context, ids []uuid.UUID, fn func(core.InstanceRow) error) error {
	rows, err := t.tx.Query(ctx, instancesSQL, pgUUID(t.org), ids != nil, uuids(ids))
	if err != nil {
		return fmt.Errorf("store: instances: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var rule pgtype.UUID
		var lh, labels, series, state []byte
		var placeholder bool
		var since, idle, carry pgtype.Timestamptz
		var hv int64
		if err := rows.Scan(&rule, &lh, &placeholder, &labels, &series, &state, &since, &idle, &hv, &carry); err != nil {
			return fmt.Errorf("store: instances: %w", err)
		}
		r := core.InstanceRow{Rule: uuid.UUID(rule.Bytes), Placeholder: placeholder, Labels: labels, SeriesLabels: series,
			EvalState: state, HistorySince: since.Time, HistoryVersion: hv}
		if carry.Valid {
			at := carry.Time
			r.CarrySince = &at
		}
		copy(r.LabelsHash[:], lh)
		if idle.Valid {
			at := idle.Time
			r.IdleSince = &at
		}
		if err := fn(r); err != nil {
			return err
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("store: instances: %w", err)
	}
	return nil
}

// WriteEvalBatch writes one chunk of rule ticks in the caller's fenced transaction (T16-007): the
// marks, the instances, the transitions, the carries (after the instances: each copies the ack of
// the row the upsert locked, #666), the events, the stats and the replay hours of the marks that
// moved. It
// moves the marks first, each only forward and only while its rule's evaluation epoch is still the
// one its tick read (#682), and writes the other rows only for the rules whose mark moved, so a
// batch committed twice writes nothing the second time and a tick that began before a restore
// writes nothing at all; it returns the instance keys it deleted (an acked instance is never
// deleted), the ids of the outbox events it inserted, which the caller stamps visible last
// (StampEventsVisible), and the rules whose mark did not move (stale: the caller reloads them).
func (t *OrgTx) WriteEvalBatch(ctx context.Context, b core.EvalBatch) (deleted []core.InstanceKey, events []int64, stale []uuid.UUID, err error) {
	if len(b.Marks) == 0 {
		return nil, nil, nil, nil
	}
	mp := dbgen.MarkEvaluatedParams{}
	for _, m := range b.Marks {
		mp.Ids = append(mp.Ids, pgUUID(m.Rule))
		mp.Ats = append(mp.Ats, stamp(m.At))
		mp.Sts = append(mp.Sts, m.Status)
		mp.Eps = append(mp.Eps, m.Epoch)
	}
	moved, err := t.q.MarkEvaluated(ctx, mp)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("store: mark evaluated: %w", err)
	}
	in := make(map[uuid.UUID]bool, len(moved))
	for _, id := range moved {
		in[uuid.UUID(id.Bytes)] = true
	}
	for _, m := range b.Marks {
		if !in[m.Rule] && !slices.Contains(stale, m.Rule) {
			stale = append(stale, m.Rule)
		}
	}
	if len(moved) == 0 {
		return nil, nil, stale, nil
	}
	if err := t.upsertInstances(ctx, b, in); err != nil {
		return nil, nil, nil, err
	}
	var sp dbgen.SettlePauseSpansParams
	for _, m := range b.Marks {
		if m.Settle && in[m.Rule] {
			sp.Ids, sp.Ats = append(sp.Ids, pgUUID(m.Rule)), append(sp.Ats, stamp(m.At))
		}
	}
	if len(sp.Ids) > 0 {
		if err := t.q.SettlePauseSpans(ctx, sp); err != nil {
			return nil, nil, nil, fmt.Errorf("store: settle pause spans: %w", err)
		}
	}
	if deleted, err = t.deleteInstances(ctx, b, in); err != nil {
		return nil, nil, nil, err
	}
	if err := t.insertTransitions(ctx, b, in); err != nil {
		return nil, nil, nil, err
	}
	if err := t.insertCarries(ctx, b, in); err != nil {
		return nil, nil, nil, err
	}
	if events, err = t.insertEvents(ctx, b, in); err != nil {
		return nil, nil, nil, err
	}
	if err := t.upsertStats(ctx, b, in); err != nil {
		return nil, nil, nil, err
	}
	if err := t.recordReplayHours(ctx, b, in); err != nil {
		return nil, nil, nil, err
	}
	return deleted, events, stale, nil
}

func (t *OrgTx) upsertInstances(ctx context.Context, b core.EvalBatch, in map[uuid.UUID]bool) error {
	p := dbgen.UpsertInstancesParams{Fencing: b.Fencing}
	for _, u := range b.Upserts {
		if !in[u.Rule] {
			continue
		}
		ring := make([]int64, len(u.FlapRing))
		for i, f := range u.FlapRing {
			ring[i] = f.UnixMilli()
		}
		rj, err := json.Marshal(ring)
		if err != nil {
			return fmt.Errorf("store: flap ring: %w", err)
		}
		p.RuleIds = append(p.RuleIds, pgUUID(u.Rule))
		p.LabelsHashes = append(p.LabelsHashes, u.LabelsHash[:])
		p.Labels = append(p.Labels, jsonOr(u.Labels))
		p.SeriesLabels = append(p.SeriesLabels, jsonOr(u.SeriesLabels))
		p.Placeholders = append(p.Placeholders, u.Placeholder)
		p.States = append(p.States, u.State)
		p.StateSinces = append(p.StateSinces, stamp(u.StateSince))
		p.ActiveAts = append(p.ActiveAts, nullStamp(u.ActiveAt))
		p.LastEvalAts = append(p.LastEvalAts, nullStamp(u.LastEvalAt))
		v, ok := floatOf(u.LastValue)
		p.LastValues, p.HasValues = append(p.LastValues, v), append(p.HasValues, ok)
		p.FiredAts = append(p.FiredAts, nullStamp(u.FiredAt))
		p.ResolvedAts = append(p.ResolvedAts, nullStamp(u.ResolvedAt))
		p.Flags = append(p.Flags, u.Flags)
		p.FlapRings = append(p.FlapRings, string(rj))
		p.EvalStates = append(p.EvalStates, string(u.EvalState))
		p.HistorySinces = append(p.HistorySinces, stamp(u.HistorySince))
		p.IdleSinces = append(p.IdleSinces, nullStamp(u.IdleSince))
		p.HistoryVersions = append(p.HistoryVersions, u.HistoryVersion)
		p.CarrySinces = append(p.CarrySinces, nullStamp(u.CarrySince))
	}
	if len(p.RuleIds) == 0 {
		return nil
	}
	if err := t.q.UpsertInstances(ctx, p); err != nil {
		return fmt.Errorf("store: upsert instances: %w", err)
	}
	return nil
}

func (t *OrgTx) deleteInstances(ctx context.Context, b core.EvalBatch, in map[uuid.UUID]bool) ([]core.InstanceKey, error) {
	p := dbgen.DeleteInstancesParams{}
	for _, k := range b.Deletes {
		if in[k.Rule] {
			p.RuleIds = append(p.RuleIds, pgUUID(k.Rule))
			p.LabelsHashes = append(p.LabelsHashes, k.LabelsHash[:])
		}
	}
	if len(p.RuleIds) == 0 {
		return nil, nil
	}
	rows, err := t.q.DeleteInstances(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: delete instances: %w", err)
	}
	out := make([]core.InstanceKey, 0, len(rows))
	for _, r := range rows {
		k := core.InstanceKey{Rule: uuid.UUID(r.RuleID.Bytes)}
		copy(k.LabelsHash[:], r.LabelsHash)
		out = append(out, k)
	}
	return out, nil
}

func (t *OrgTx) insertTransitions(ctx context.Context, b core.EvalBatch, in map[uuid.UUID]bool) error {
	p := dbgen.InsertTransitionsParams{Fencing: b.Fencing}
	for _, r := range b.Transitions {
		if !in[r.Rule] {
			continue
		}
		from := ""
		if r.From != nil {
			from = *r.From
		}
		p.Ats = append(p.Ats, stamp(r.At))
		p.Ids = append(p.Ids, pgUUID(r.ID))
		p.RuleIds = append(p.RuleIds, pgUUID(r.Rule))
		p.RuleVersions = append(p.RuleVersions, r.RuleVersion)
		p.LabelsHashes = append(p.LabelsHashes, r.LabelsHash[:])
		p.Kinds = append(p.Kinds, r.Kind)
		p.FromStates = append(p.FromStates, from)
		p.ToStates = append(p.ToStates, r.To)
		p.FromSinces = append(p.FromSinces, stamp(r.FromSince))
		p.FlagsBefores = append(p.FlagsBefores, r.FlagsBefore)
		p.FlagsAfters = append(p.FlagsAfters, r.FlagsAfter)
		p.ActiveAts = append(p.ActiveAts, nullStamp(r.ActiveAt))
		v, ok := floatOf(r.Value)
		p.Vals, p.HasValues = append(p.Vals, v), append(p.HasValues, ok)
		th, ok := floatOf(r.Threshold)
		p.Thresholds, p.HasThresholds = append(p.Thresholds, th), append(p.HasThresholds, ok)
		p.Severities = append(p.Severities, r.Severity)
		p.Bindings = append(p.Bindings, pgUUID(r.Binding))
		p.Labels = append(p.Labels, string(r.Labels))
		p.DataStatuses = append(p.DataStatuses, r.DataStatus)
		p.StateSinces = append(p.StateSinces, nullStamp(r.StateSince))
		p.FiredAts = append(p.FiredAts, nullStamp(r.FiredAt))
		p.ResolvedAts = append(p.ResolvedAts, nullStamp(r.ResolvedAt))
	}
	if len(p.Ats) == 0 {
		return nil
	}
	if err := t.q.InsertTransitions(ctx, p); err != nil {
		return fmt.Errorf("store: insert transitions: %w", err)
	}
	return nil
}

func (t *OrgTx) insertCarries(ctx context.Context, b core.EvalBatch, in map[uuid.UUID]bool) error {
	p := dbgen.InsertCarriesParams{Fencing: b.Fencing}
	for _, c := range b.Carries {
		if !in[c.Rule] {
			continue
		}
		p.Ats = append(p.Ats, stamp(c.At))
		p.Ids = append(p.Ids, pgUUID(c.ID))
		p.RuleIds = append(p.RuleIds, pgUUID(c.Rule))
		p.RuleVersions = append(p.RuleVersions, c.RuleVersion)
		p.LabelsHashes = append(p.LabelsHashes, c.LabelsHash[:])
		p.Reasons = append(p.Reasons, c.Reason)
		p.States = append(p.States, c.State)
		p.StateSinces = append(p.StateSinces, stamp(c.StateSince))
		p.Flags = append(p.Flags, c.Flags)
		p.DataStatuses = append(p.DataStatuses, c.DataStatus)
		p.ActiveAts = append(p.ActiveAts, nullStamp(c.ActiveAt))
		p.FiredAts = append(p.FiredAts, nullStamp(c.FiredAt))
		p.ResolvedAts = append(p.ResolvedAts, nullStamp(c.ResolvedAt))
		p.Severities = append(p.Severities, c.Severity)
		p.Labels = append(p.Labels, jsonOr(c.Labels))
		p.Bindings = append(p.Bindings, pgUUID(c.Binding))
	}
	if len(p.Ats) == 0 {
		return nil
	}
	if err := t.q.InsertCarries(ctx, p); err != nil {
		return fmt.Errorf("store: insert carries: %w", err)
	}
	return nil
}

// recordReplayHours records the batch's replay hours that a moved mark falls in (#666 §4.1).
func (t *OrgTx) recordReplayHours(ctx context.Context, b core.EvalBatch, in map[uuid.UUID]bool) error {
	var hours []pgtype.Timestamptz
	for _, h := range b.ReplayHours {
		for _, m := range b.Marks {
			if in[m.Rule] && m.At.UTC().Truncate(time.Hour).Equal(h) {
				hours = append(hours, stamp(h))
				break
			}
		}
	}
	if len(hours) == 0 {
		return nil
	}
	if err := t.q.RecordReplayHours(ctx, hours); err != nil {
		return fmt.Errorf("store: record replay hours: %w", err)
	}
	return nil
}

func (t *OrgTx) insertEvents(ctx context.Context, b core.EvalBatch, in map[uuid.UUID]bool) ([]int64, error) {
	p := dbgen.InsertEventsParams{Fencing: b.Fencing}
	for _, e := range b.Events {
		if !in[e.Rule] {
			continue
		}
		p.RuleIds = append(p.RuleIds, pgUUID(e.Rule))
		p.LabelsHashes = append(p.LabelsHashes, e.LabelsHash[:])
		p.Kinds = append(p.Kinds, e.Kind)
		p.IdemKeys = append(p.IdemKeys, e.IdemKey[:])
		p.Bodies = append(p.Bodies, string(e.Body))
	}
	if len(p.RuleIds) == 0 {
		return nil, nil
	}
	ids, err := t.q.InsertEvents(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: insert events: %w", err)
	}
	return ids, nil
}

// missedRange is one element of rule_eval_stats.missed_ranges.
type missedRange struct {
	First  int64  `json:"first"`
	Last   int64  `json:"last"`
	N      int    `json:"n"`
	Reason string `json:"reason"`
}

func (t *OrgTx) upsertStats(ctx context.Context, b core.EvalBatch, in map[uuid.UUID]bool) error {
	var ps []dbgen.UpsertEvalStatParams
	for _, s := range b.Stats {
		if !in[s.Rule] {
			continue
		}
		ranges := []missedRange{}
		missed := 0
		if m := s.Missed; m != nil {
			ranges = append(ranges, missedRange{First: m.First.UnixMilli(), Last: m.Last.UnixMilli(), N: m.N, Reason: m.Reason})
			missed = m.N
		}
		rj, err := json.Marshal(ranges)
		if err != nil {
			return fmt.Errorf("store: missed ranges: %w", err)
		}
		ps = append(ps, dbgen.UpsertEvalStatParams{Hour: stamp(s.Hour), RuleID: pgUUID(s.Rule), Errors: b2i(s.Err), Late: b2i(s.Late),
			Missed: clamp32(int64(missed)), Ranges: rj, DurMs: s.DurMs, DurMaxMs: clamp32(s.DurMs)})
	}
	if len(ps) == 0 {
		return nil
	}
	var first error
	t.q.UpsertEvalStat(ctx, ps).Exec(func(_ int, err error) {
		if err != nil && first == nil {
			first = err
		}
	})
	if first != nil {
		return fmt.Errorf("store: upsert eval stats: %w", first)
	}
	return nil
}

// jsonOr is a JSON object column's text; nil is {}.
func jsonOr(b []byte) string {
	if len(b) == 0 {
		return "{}"
	}
	return string(b)
}

func b2i(b bool) int32 {
	if b {
		return 1
	}
	return 0
}

// clamp32 is v bounded to [0, MaxInt32].
func clamp32(v int64) int32 { return int32(min(max(v, 0), 1<<31-1)) } //nolint:gosec // clamped

func uuids(ids []uuid.UUID) []pgtype.UUID {
	out := make([]pgtype.UUID, len(ids))
	for i, id := range ids {
		out[i] = pgUUID(id)
	}
	return out
}

func floatOf(v *float64) (float64, bool) {
	if v == nil {
		return 0, false
	}
	return *v, true
}
