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

// The alert events (#792 §3.2, T16-043): the statements of queries/alertevents.sql, each in the
// history service's organisation-bound snapshot.

// EventRule is a rule, deleted or not, as the event list needs it: its creation, and its head's
// owner team, interval and severity.
type EventRule struct {
	ID          uuid.UUID
	UID, Title  string
	Paused      bool
	DeletedAt   *time.Time
	LastEvalAt  *time.Time
	CreatedAt   time.Time
	ResumedAt   *time.Time
	HeadVersion int64
	Interval    string
	Severity    string
	Authz       core.RuleAuthzRef
}

// EventRow is the row that began a run of an instance in an active state. In the reads of the runs
// at a time and of the live ones the start may be past retention: ID and At are then zero, Since is
// the true start when the instance's own row still knows it, and the rest is what else still tells
// of the run ("" and 0: nothing does).
type EventRow struct {
	Key              core.InstanceKey
	At               time.Time
	ID               uuid.UUID
	Since            *time.Time
	State            string
	Severity         string
	Value, Threshold *float64
	RuleVersion      int64
	Labels           []byte
}

// EventEnd is the state row that followed a run, with the flags before it.
type EventEnd struct {
	At          time.Time
	To          string
	FlagsBefore int16
}

// EventAck is the last ack (or unack) written in a run.
type EventAck struct {
	At    time.Time
	Acked bool
	By    *uuid.UUID
}

// RuleDeletion is a past deletion of a restored rule.
type RuleDeletion struct{ DeletedAt, RestoredAt time.Time }

// RuleSubset is the rules an event read covers: All, or IDs.
type RuleSubset struct {
	All bool
	IDs []uuid.UUID
}

// EventPos is a position in the starts, newest first: strictly before (At, ID).
type EventPos struct {
	At time.Time
	ID uuid.UUID
}

// LivePos is a position in the live runs: strictly before (Since, Rule, LabelsHash).
type LivePos struct {
	Since time.Time
	Key   core.InstanceKey
}

func keyParams(keys []core.InstanceKey) ([]pgtype.UUID, [][]byte) {
	ids, hashes := make([]pgtype.UUID, len(keys)), make([][]byte, len(keys))
	for i, k := range keys {
		ids[i], hashes[i] = pgUUID(k.Rule), append([]byte{}, k.LabelsHash[:]...)
	}
	return ids, hashes
}

func stamps(ts []time.Time) []pgtype.Timestamptz {
	out := make([]pgtype.Timestamptz, len(ts))
	for i, t := range ts {
		out[i] = stamp(t)
	}
	return out
}

// EventRules lists every rule of the organisation, deleted too, in id order.
func (t *OrgTx) EventRules(ctx context.Context) ([]EventRule, error) {
	rows, err := t.q.EventRules(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: event rules: %w", err)
	}
	out := make([]EventRule, len(rows))
	for i, r := range rows {
		id := uuid.UUID(r.ID.Bytes)
		out[i] = EventRule{ID: id, UID: r.Uid, Title: r.Title, Paused: r.Paused, DeletedAt: tsPtr(r.DeletedAt), LastEvalAt: tsPtr(r.LastEvalAt),
			CreatedAt: r.CreatedAt.Time.UTC(), ResumedAt: tsPtr(r.ResumedAt), HeadVersion: r.HeadVersion, Interval: r.Interval, Severity: r.Severity,
			Authz: core.RuleAuthzRef{ID: id, UID: r.Uid, OwnerTeam: r.OwnerTeam, Deleted: r.DeletedAt.Valid}}
	}
	return out, nil
}

// EventDeletions reads the past deletions of every rule.
func (t *OrgTx) EventDeletions(ctx context.Context) (map[uuid.UUID][]RuleDeletion, error) {
	rows, err := t.q.EventDeletions(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: event deletions: %w", err)
	}
	out := map[uuid.UUID][]RuleDeletion{}
	for _, r := range rows {
		id := uuid.UUID(r.RuleID.Bytes)
		out[id] = append(out[id], RuleDeletion{DeletedAt: r.DeletedAt.Time.UTC(), RestoredAt: r.RestoredAt.Time.UTC()})
	}
	return out, nil
}

func eventRow(r dbgen.EventStartsRow) EventRow {
	return EventRow{Key: core.InstanceKey{Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash)}, At: r.At.Time.UTC(),
		ID: uuid.UUID(r.ID.Bytes), State: r.ToState, Severity: r.Severity, Value: f8Ptr(r.Value), Threshold: f8Ptr(r.Threshold),
		RuleVersion: r.RuleVersion, Labels: []byte(r.Labels)}
}

// EventStarts reads a batch of the starts in [from, to) of every rule, newest first.
func (t *OrgTx) EventStarts(ctx context.Context, from, to time.Time, before EventPos, lim int) ([]EventRow, error) {
	rows, err := t.q.EventStarts(ctx, dbgen.EventStartsParams{OrgID: pgUUID(t.org), FromAt: stamp(from), ToAt: stamp(to), BeforeAt: stamp(before.At),
		BeforeID: pgUUID(before.ID), Lim: limit32(lim)})
	if err != nil {
		return nil, fmt.Errorf("store: event starts: %w", err)
	}
	out := make([]EventRow, len(rows))
	for i, r := range rows {
		out[i] = eventRow(r)
	}
	return out, nil
}

// RuleEventStarts reads the starts in [from, to) of the given rules, each strictly before its own
// position and at most lim, newest first within a rule.
func (t *OrgTx) RuleEventStarts(ctx context.Context, rules []uuid.UUID, before []EventPos, from, to time.Time, lim int) ([]EventRow, error) {
	p := dbgen.RuleEventStartsParams{OrgID: pgUUID(t.org), RuleIds: pgUUIDs(rules), FromAt: stamp(from), ToAt: stamp(to), Lim: limit32(lim)}
	for _, b := range before {
		p.BeforeAts, p.BeforeIds = append(p.BeforeAts, stamp(b.At)), append(p.BeforeIds, pgUUID(b.ID))
	}
	rows, err := t.q.RuleEventStarts(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: rule event starts: %w", err)
	}
	out := make([]EventRow, len(rows))
	for i, r := range rows {
		out[i] = eventRow(dbgen.EventStartsRow(r))
	}
	return out, nil
}

// EventsRunningAt reads the runs of the rules that contain at, one per instance, of at most lim
// candidates in key order; more reports that there are further candidates.
func (t *OrgTx) EventsRunningAt(ctx context.Context, rules RuleSubset, at time.Time, lim int) (runs []EventRow, more bool, err error) {
	rows, err := t.q.EventsRunningAt(ctx, dbgen.EventsRunningAtParams{OrgID: pgUUID(t.org), At: stamp(at), ReadAll: rules.All, RuleIds: pgUUIDs(rules.IDs),
		Lim: limit32(lim + 1)})
	if err != nil {
		return nil, false, fmt.Errorf("store: events running at: %w", err)
	}
	out := make([]EventRow, 0, len(rows))
	for _, r := range rows[:min(len(rows), lim)] {
		if !r.Runs {
			continue
		}
		run := EventRow{Key: core.InstanceKey{Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash)}, Since: tsPtr(r.Since),
			State: r.State, Severity: r.Severity, Value: f8Ptr(r.Value), Threshold: f8Ptr(r.Threshold), RuleVersion: r.RuleVersion, Labels: []byte(r.Labels)}
		if r.StartAt.Valid {
			run.At = r.StartAt.Time.UTC()
		}
		out = append(out, run)
	}
	return out, len(rows) > lim, nil
}

// EventEnds reads the first state row of each key after its time; a key without one is absent. The
// result is by position in keys.
func (t *OrgTx) EventEnds(ctx context.Context, keys []core.InstanceKey, after []time.Time) (map[int]EventEnd, error) {
	ids, hashes := keyParams(keys)
	rows, err := t.q.EventEnds(ctx, dbgen.EventEndsParams{OrgID: pgUUID(t.org), RuleIds: ids, LabelsHashes: hashes, AfterAts: stamps(after)})
	if err != nil {
		return nil, fmt.Errorf("store: event ends: %w", err)
	}
	out := make(map[int]EventEnd, len(rows))
	for _, r := range rows {
		out[int(r.Ord)-1] = EventEnd{At: r.At.Time.UTC(), To: r.ToState, FlagsBefore: r.FlagsBefore}
	}
	return out, nil
}

// EventAcks reads the last ack or unack of each key's run, whose start lies in [from, to]; by
// position in keys.
func (t *OrgTx) EventAcks(ctx context.Context, keys []core.InstanceKey, from, to []time.Time) (map[int]EventAck, error) {
	ids, hashes := keyParams(keys)
	rows, err := t.q.EventAcks(ctx, dbgen.EventAcksParams{OrgID: pgUUID(t.org), RuleIds: ids, LabelsHashes: hashes, SinceFroms: stamps(from),
		SinceTos: stamps(to)})
	if err != nil {
		return nil, fmt.Errorf("store: event acks: %w", err)
	}
	out := make(map[int]EventAck, len(rows))
	for _, r := range rows {
		out[int(r.Ord)-1] = EventAck{At: r.At.Time.UTC(), Acked: r.Acked, By: uuidPtr(r.ActorID)}
	}
	return out, nil
}

// EventInstances reads the given instances' own rows: state, flags and ack only.
func (t *OrgTx) EventInstances(ctx context.Context, keys []core.InstanceKey) (map[core.InstanceKey]InstanceRecord, error) {
	ids, hashes := keyParams(keys)
	rows, err := t.q.EventInstances(ctx, dbgen.EventInstancesParams{OrgID: pgUUID(t.org), RuleIds: ids, LabelsHashes: hashes})
	if err != nil {
		return nil, fmt.Errorf("store: event instances: %w", err)
	}
	out := make(map[core.InstanceKey]InstanceRecord, len(rows))
	for _, r := range rows {
		rec := InstanceRecord{Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash), State: r.State, StateSince: r.StateSince.Time.UTC(),
			Flags: r.Flags, AckedBy: uuidPtr(r.AckedBy), AckedAt: tsPtr(r.AckedAt), Episode: r.Episode, AckedEpisode: i8Ptr(r.AckedEpisode)}
		out[core.InstanceKey{Rule: rec.Rule, LabelsHash: rec.LabelsHash}] = rec
	}
	return out, nil
}

// EventsLive reads a batch of the alerts that fire now and began before to, newest first.
func (t *OrgTx) EventsLive(ctx context.Context, rules RuleSubset, to time.Time, before LivePos, lim int) ([]EventRow, error) {
	rows, err := t.q.EventsLive(ctx, dbgen.EventsLiveParams{OrgID: pgUUID(t.org), ToAt: stamp(to), ReadAll: rules.All, RuleIds: pgUUIDs(rules.IDs),
		BeforeSince: stamp(before.Since), BeforeRule: pgUUID(before.Key.Rule), BeforeHash: append([]byte{}, before.Key.LabelsHash[:]...), Lim: limit32(lim)})
	if err != nil {
		return nil, fmt.Errorf("store: live events: %w", err)
	}
	out := make([]EventRow, len(rows))
	for i, r := range rows {
		out[i] = EventRow{Key: core.InstanceKey{Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash)}, Since: tsPtr(r.StateSince),
			State: core.StateFiring, Severity: r.Severity, Value: f8Ptr(r.Value), Threshold: f8Ptr(r.Threshold), RuleVersion: r.RuleVersion, Labels: []byte(r.Labels)}
		if r.StartAt.Valid {
			out[i].At = r.StartAt.Time.UTC()
		}
	}
	return out, nil
}

// EventsFiringNow counts the alerts of the rules that fire now.
func (t *OrgTx) EventsFiringNow(ctx context.Context, rules RuleSubset) (int64, error) {
	n, err := t.q.EventsFiringNow(ctx, dbgen.EventsFiringNowParams{OrgID: pgUUID(t.org), ReadAll: rules.All, RuleIds: pgUUIDs(rules.IDs)})
	if err != nil {
		return 0, fmt.Errorf("store: events firing now: %w", err)
	}
	return n, nil
}

// RuleVersionRef names a version of a rule.
type RuleVersionRef struct {
	Rule    uuid.UUID
	Version int64
}

// EventRuleLabels reads the names of the labels that the versions set themselves.
func (t *OrgTx) EventRuleLabels(ctx context.Context, refs []RuleVersionRef) (map[RuleVersionRef][]string, error) {
	p := dbgen.EventRuleLabelsParams{OrgID: pgUUID(t.org)}
	for _, r := range refs {
		p.RuleIds, p.Versions = append(p.RuleIds, pgUUID(r.Rule)), append(p.Versions, r.Version)
	}
	rows, err := t.q.EventRuleLabels(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: event rule labels: %w", err)
	}
	out := make(map[RuleVersionRef][]string, len(rows))
	for _, r := range rows {
		out[RuleVersionRef{Rule: uuid.UUID(r.RuleID.Bytes), Version: r.Version}] = r.Names
	}
	return out, nil
}

// EventCoverage is the start of the organisation's recorded evaluation hours; nil without one.
func (t *OrgTx) EventCoverage(ctx context.Context) (*time.Time, error) {
	rows, err := t.q.EventCoverage(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: event coverage: %w", err)
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return tsPtr(rows[0]), nil
}

// EvalGaps reads the newest lim runs of whole hours in [lo, hi) without a recorded evaluation; lo and
// hi are whole hours.
func (t *OrgTx) EvalGaps(ctx context.Context, lo, hi time.Time, lim int) ([]core.EventGap, error) {
	if !lo.Before(hi) {
		return nil, nil
	}
	rows, err := t.q.EvalGaps(ctx, dbgen.EvalGapsParams{OrgID: pgUUID(t.org), Lo: stamp(lo), Hi: stamp(hi), Lim: limit32(lim)})
	if err != nil {
		return nil, fmt.Errorf("store: evaluation gaps: %w", err)
	}
	out := make([]core.EventGap, len(rows))
	for i, r := range rows {
		out[i] = core.EventGap{From: r.FromAt.Time.UTC(), To: r.ToAt.Time.UTC()}
	}
	return out, nil
}
