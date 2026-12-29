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

// The ack write and the live feed's reads (#640 §3.3, T11 §4.6). Every statement runs in the
// caller's organisation-bound transaction and names org_id (T11-002).

// AckInstance is an instance of a live rule locked for an ack (LockInstanceForAck): its key and
// display fields, its episode and ack columns, and the rule's head version, severity and
// annotations.
type AckInstance struct {
	InstanceRecord
	RuleVersion int64
}

// AckSet is the ack columns an ack writes; nil clears them (unack).
type AckSet struct {
	By      uuid.UUID
	At      time.Time
	Episode int64
}

// AckLogRow is one alert_ack_log row; RuleUID is the rule's uid ("" when the rule is gone) and
// RuleDeleted whether it is soft-deleted or gone.
type AckLogRow struct {
	Seq         int64
	At          time.Time
	Rule        uuid.UUID
	RuleUID     string
	RuleDeleted bool
	LabelsHash  [8]byte
	Acked       bool
	Actor       core.Actor
}

// HumanTransition is the alert_transitions row of an ack or unack (#640 §4.1 step 6).
type HumanTransition struct {
	core.TransitionRow
	EntityID *uuid.UUID
	Actor    core.Actor
}

// HumanEvent is the alert_events row of an ack or unack (#640 §4.1 step 7): kind flag, fencing
// NULL, visible at once.
type HumanEvent struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	IdemKey    [32]byte
	Body       []byte
	Visible    time.Time
}

// FeedRule is a rule as the feed resolves it: its uid and whether it is deleted.
type FeedRule struct {
	UID     string
	Deleted bool
}

func tsOf(p *time.Time) pgtype.Timestamptz {
	if p == nil {
		return pgtype.Timestamptz{}
	}
	return ts(*p)
}

func f8(p *float64) pgtype.Float8 {
	if p == nil {
		return pgtype.Float8{}
	}
	return pgtype.Float8{Float64: *p, Valid: true}
}

func uuidOf(p *uuid.UUID) pgtype.UUID {
	if p == nil {
		return pgtype.UUID{}
	}
	return pgUUID(*p)
}

// ClockTimestamp reads clock_timestamp() once.
func (t *OrgTx) ClockTimestamp(ctx context.Context) (time.Time, error) {
	v, err := t.q.ClockTimestamp(ctx)
	if err != nil {
		return time.Time{}, fmt.Errorf("store: clock: %w", err)
	}
	return v.Time.UTC(), nil
}

// LockInstanceForAck locks one instance of a live rule (FOR NO KEY UPDATE), or core.ErrNotFound.
func (t *OrgTx) LockInstanceForAck(ctx context.Context, rule uuid.UUID, lh [8]byte) (AckInstance, error) {
	r, err := t.q.LockInstanceForAck(ctx, dbgen.LockInstanceForAckParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), LabelsHash: lh[:]})
	if err != nil {
		return AckInstance{}, notFound("lock instance", err)
	}
	out := AckInstance{RuleVersion: r.HeadVersion, InstanceRecord: InstanceRecord{RuleUID: r.Uid, RuleTitle: r.Title, Rule: uuid.UUID(r.RuleID.Bytes),
		LabelsHash: hash8(r.LabelsHash), Labels: []byte(r.Labels), Placeholder: r.IsPlaceholder, State: r.State,
		StateSince: r.StateSince.Time.UTC(), ActiveAt: tsPtr(r.ActiveAt), FiredAt: tsPtr(r.FiredAt), ResolvedAt: tsPtr(r.ResolvedAt),
		LastEvalAt: tsPtr(r.LastEvalAt), LastValue: f8Ptr(r.LastValue), Flags: r.Flags, Data: r.Data, EntityID: uuidPtr(r.EntityID),
		AckedBy: uuidPtr(r.AckedBy), AckedAt: tsPtr(r.AckedAt), Severity: r.Severity, Annotations: []byte(r.Annotations),
		Episode: r.Episode, AckedEpisode: i8Ptr(r.AckedEpisode)}}
	return out, t.nameAcks(ctx, []*InstanceRecord{&out.InstanceRecord})
}

// InstanceBinding is the tenant binding of the instance's newest transition; false when it has none.
func (t *OrgTx) InstanceBinding(ctx context.Context, rule uuid.UUID, lh [8]byte) (uuid.UUID, bool, error) {
	rows, err := t.q.InstanceBinding(ctx, dbgen.InstanceBindingParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), LabelsHash: lh[:]})
	if err != nil {
		return uuid.Nil, false, fmt.Errorf("store: instance binding: %w", err)
	}
	if len(rows) == 0 {
		return uuid.Nil, false, nil
	}
	return uuid.UUID(rows[0].Bytes), true, nil
}

// SetAck writes the ack columns of one instance (nil: clears them). It never writes state.
func (t *OrgTx) SetAck(ctx context.Context, rule uuid.UUID, lh [8]byte, a *AckSet) error {
	p := dbgen.SetAckParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), LabelsHash: lh[:]}
	if a != nil {
		p.Bit, p.AckedBy, p.AckedAt, p.AckedEpisode = 1, pgUUID(a.By), ts(a.At), pgtype.Int8{Int64: a.Episode, Valid: true}
	}
	if err := t.q.SetAck(ctx, p); err != nil {
		return fmt.Errorf("store: set ack: %w", err)
	}
	return nil
}

// NextAckSeq takes the organisation's next ack seq, locking its seq row to COMMIT.
func (t *OrgTx) NextAckSeq(ctx context.Context) (int64, error) {
	n, err := t.q.NextAckSeq(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: next ack seq: %w", err)
	}
	return n, nil
}

// InsertAckLog writes one ack log row.
func (t *OrgTx) InsertAckLog(ctx context.Context, r AckLogRow) error {
	lh := r.LabelsHash
	err := t.q.InsertAckLog(ctx, dbgen.InsertAckLogParams{OrgID: pgUUID(t.org), Seq: r.Seq, At: ts(r.At), RuleID: pgUUID(r.Rule),
		LabelsHash: lh[:], Acked: r.Acked, ActorKind: string(r.Actor.Kind), ActorID: pgUUID(r.Actor.ID)})
	if err != nil {
		return fmt.Errorf("store: insert ack log: %w", err)
	}
	return nil
}

// AckSeqNow reads the organisation's last ack seq and its pruned_through (0, 0 without a row).
func (t *OrgTx) AckSeqNow(ctx context.Context) (seq, prunedThrough int64, err error) {
	rows, err := t.q.AckSeqNow(ctx, pgUUID(t.org))
	if err != nil {
		return 0, 0, fmt.Errorf("store: ack seq: %w", err)
	}
	if len(rows) == 0 {
		return 0, 0, nil
	}
	return rows[0].Seq, rows[0].PrunedThrough, nil
}

// AckLogPage reads up to limit log rows with after < seq ≤ high in seq order, and pruned_through,
// in one statement (one snapshot): the watermark comes with an empty page too, and is 0 when the
// organisation has no seq row (no ack ever).
func (t *OrgTx) AckLogPage(ctx context.Context, after, high int64, limit int) (int64, []AckLogRow, error) {
	rows, err := t.q.AckLogPage(ctx, dbgen.AckLogPageParams{OrgID: pgUUID(t.org), After: after, High: high, Lim: limit32(limit)})
	if err != nil {
		return 0, nil, fmt.Errorf("store: ack log page: %w", err)
	}
	var pt int64
	out := make([]AckLogRow, 0, len(rows))
	for _, r := range rows {
		pt = r.PrunedThrough
		if r.Seq == 0 { // the empty page's row
			continue
		}
		out = append(out, AckLogRow{Seq: r.Seq, At: r.At.Time.UTC(), Rule: uuid.UUID(r.RuleID.Bytes), RuleUID: r.Uid, RuleDeleted: r.Deleted,
			LabelsHash: hash8(r.LabelsHash), Acked: r.Acked, Actor: core.Actor{Kind: core.ActorKind(r.ActorKind), ID: uuid.UUID(r.ActorID.Bytes)}})
	}
	actors := make([]*core.Actor, len(out))
	for i := range out {
		actors[i] = &out[i].Actor
	}
	return pt, out, t.NameActors(ctx, actors...)
}

// PruneAckLog deletes the contiguous prefix of the log older than cutoff and moves
// pruned_through (#640 §3.3): under the seq row's lock (it waits for acks in flight), P is the
// newest seq older than cutoff but below the oldest seq not older; rows ≤ P go. It returns the
// rows deleted; an organisation without a seq row has nothing to prune.
func (t *OrgTx) PruneAckLog(ctx context.Context, cutoff time.Time) (int64, error) {
	seqs, err := t.q.LockAckSeq(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: lock ack seq: %w", err)
	}
	if len(seqs) == 0 {
		return 0, nil
	}
	p, err := t.q.AckPrunePoint(ctx, dbgen.AckPrunePointParams{OrgID: pgUUID(t.org), Cutoff: ts(cutoff), High: seqs[0]})
	if err != nil {
		return 0, fmt.Errorf("store: ack prune point: %w", err)
	}
	if p < 1 {
		return 0, nil
	}
	n, err := t.q.DeleteAckLogThrough(ctx, dbgen.DeleteAckLogThroughParams{OrgID: pgUUID(t.org), Through: p})
	if err != nil {
		return 0, fmt.Errorf("store: prune ack log: %w", err)
	}
	if err := t.q.MoveAckPruned(ctx, dbgen.MoveAckPrunedParams{OrgID: pgUUID(t.org), Through: p}); err != nil {
		return 0, fmt.Errorf("store: ack prune watermark: %w", err)
	}
	return n, nil
}

// InsertHumanTransition writes an ack's transition row.
func (t *OrgTx) InsertHumanTransition(ctx context.Context, r HumanTransition) error {
	lh := r.LabelsHash
	err := t.q.InsertHumanTransition(ctx, dbgen.InsertHumanTransitionParams{OrgID: pgUUID(t.org), At: ts(r.At), ID: pgUUID(r.ID),
		RuleID: pgUUID(r.Rule), RuleVersion: r.RuleVersion, LabelsHash: lh[:], State: pgtype.Text{String: r.To, Valid: true},
		FromSince: ts(r.FromSince), FlagsBefore: r.FlagsBefore, FlagsAfter: r.FlagsAfter, ActiveAt: tsOf(r.ActiveAt), Value: f8(r.Value),
		Severity: r.Severity, EntityID: uuidOf(r.EntityID), Binding: pgUUID(r.Binding), Labels: r.Labels, DataStatus: r.DataStatus,
		ActorKind: pgtype.Text{String: string(r.Actor.Kind), Valid: true}, ActorID: pgUUID(r.Actor.ID)})
	if err != nil {
		return fmt.Errorf("store: insert ack transition: %w", err)
	}
	return nil
}

// InsertHumanEvent writes an ack's outbox event and returns its id.
func (t *OrgTx) InsertHumanEvent(ctx context.Context, e HumanEvent) (int64, error) {
	lh := e.LabelsHash
	id, err := t.q.InsertHumanEvent(ctx, dbgen.InsertHumanEventParams{OrgID: pgUUID(t.org), RuleID: pgUUID(e.Rule), LabelsHash: lh[:],
		IdemKey: e.IdemKey[:], Body: e.Body, VisibleAt: ts(e.Visible)})
	if err != nil {
		return 0, fmt.Errorf("store: insert ack event: %w", err)
	}
	return id, nil
}

func feedRecord(r dbgen.FeedLiveInstancesRow) InstanceRecord {
	return InstanceRecord{RuleUID: r.Uid, Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash), Labels: []byte(r.Labels),
		Placeholder: r.IsPlaceholder, State: r.State, StateSince: r.StateSince.Time.UTC(), ActiveAt: tsPtr(r.ActiveAt), FiredAt: tsPtr(r.FiredAt),
		ResolvedAt: tsPtr(r.ResolvedAt), LastEvalAt: tsPtr(r.LastEvalAt), LastValue: f8Ptr(r.LastValue), Flags: r.Flags, Data: r.Data,
		EntityID: uuidPtr(r.EntityID), AckedBy: uuidPtr(r.AckedBy), AckedAt: tsPtr(r.AckedAt), Episode: r.Episode, AckedEpisode: i8Ptr(r.AckedEpisode),
		IncidentNumber: incidentNumber(r.IncidentNumber)}
}

// incidentNumber is a feed read's incident number, nil for 0 (none).
func incidentNumber(n int64) *int64 {
	if n <= 0 {
		return nil
	}
	return &n
}

// FeedInstancesByKeys reads the given instances of live rules with their labels; an instance gone
// (or of a deleted rule) is absent.
func (t *OrgTx) FeedInstancesByKeys(ctx context.Context, keys []core.InstanceKey) (map[core.InstanceKey]InstanceRecord, error) {
	if len(keys) == 0 {
		return map[core.InstanceKey]InstanceRecord{}, nil
	}
	p := dbgen.FeedInstancesByKeysParams{OrgID: pgUUID(t.org), RuleIds: make([]pgtype.UUID, len(keys)), LabelsHashes: make([][]byte, len(keys))}
	for i, k := range keys {
		lh := k.LabelsHash
		p.RuleIds[i], p.LabelsHashes[i] = pgUUID(k.Rule), lh[:]
	}
	rows, err := t.q.FeedInstancesByKeys(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: feed instances by keys: %w", err)
	}
	recs := make([]InstanceRecord, 0, len(rows))
	for _, r := range rows {
		recs = append(recs, feedRecord(dbgen.FeedLiveInstancesRow(r)))
	}
	return t.byKey(ctx, recs)
}

// FeedLiveInstances reads one page of live instances (state ≠ normal) of the given live rules
// (every live rule when rules is nil), strictly after (afterRule, afterHash).
func (t *OrgTx) FeedLiveInstances(ctx context.Context, rules []uuid.UUID, afterRule uuid.UUID, afterHash []byte, limit int) ([]InstanceRecord, error) {
	if afterHash == nil {
		afterHash = []byte{}
	}
	rows, err := t.q.FeedLiveInstances(ctx, dbgen.FeedLiveInstancesParams{OrgID: pgUUID(t.org), RuleIds: feedRuleIDs(rules), AfterRule: pgUUID(afterRule),
		AfterHash: afterHash, Lim: limit32(limit)})
	if err != nil {
		return nil, fmt.Errorf("store: feed live instances: %w", err)
	}
	out := make([]InstanceRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, feedRecord(r))
	}
	return t.named(ctx, out)
}

// FeedRules reads the uid and deleted flag of the given rules; an unknown id is absent.
func (t *OrgTx) FeedRules(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]FeedRule, error) {
	pids := make([]pgtype.UUID, len(ids))
	for i, id := range ids {
		pids[i] = pgUUID(id)
	}
	rows, err := t.q.FeedRules(ctx, dbgen.FeedRulesParams{OrgID: pgUUID(t.org), Ids: pids})
	if err != nil {
		return nil, fmt.Errorf("store: feed rules: %w", err)
	}
	out := make(map[uuid.UUID]FeedRule, len(rows))
	for _, r := range rows {
		out[uuid.UUID(r.ID.Bytes)] = FeedRule{UID: r.Uid, Deleted: r.Deleted}
	}
	return out, nil
}

// FeedRuleIDs resolves live rule uids to ids; an unknown or deleted uid is absent.
func (t *OrgTx) FeedRuleIDs(ctx context.Context, uids []string) (map[string]uuid.UUID, error) {
	rows, err := t.q.FeedRuleIDs(ctx, dbgen.FeedRuleIDsParams{OrgID: pgUUID(t.org), Uids: uids})
	if err != nil {
		return nil, fmt.Errorf("store: feed rule ids: %w", err)
	}
	out := make(map[string]uuid.UUID, len(rows))
	for _, r := range rows {
		out[r.Uid] = uuid.UUID(r.ID.Bytes)
	}
	return out, nil
}

// FeedKey is an instance's place in a snapshot's key order: (rule id, labels_hash).
type FeedKey struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
}

// feedRuleIDs is a rule filter as the statements take it (empty: every rule).
func feedRuleIDs(rules []uuid.UUID) []pgtype.UUID {
	ids := make([]pgtype.UUID, len(rules))
	for i, r := range rules {
		ids[i] = pgUUID(r)
	}
	return ids
}

// FeedRangeBound is a snapshot span's upper bound (#670 §3.4): the live instance key skip rows
// after (afterRule, afterHash) of the given rules (every rule when rules is nil; a deleted rule's
// keys count too), ok false past the end. A nil afterHash is before every key of afterRule.
func (t *OrgTx) FeedRangeBound(ctx context.Context, rules []uuid.UUID, afterRule uuid.UUID, afterHash []byte, skip int) (FeedKey, bool, error) {
	if afterHash == nil {
		afterHash = []byte{}
	}
	rows, err := t.q.FeedRangeBound(ctx, dbgen.FeedRangeBoundParams{OrgID: pgUUID(t.org), RuleIds: feedRuleIDs(rules), AfterRule: pgUUID(afterRule),
		AfterHash: afterHash, Skip: int32(min(max(skip, 0), 1<<20))}) //nolint:gosec // clamped
	if err != nil {
		return FeedKey{}, false, fmt.Errorf("store: feed range bound: %w", err)
	}
	if len(rows) == 0 {
		return FeedKey{}, false, nil
	}
	return FeedKey{Rule: uuid.UUID(rows[0].RuleID.Bytes), LabelsHash: hash8(rows[0].LabelsHash)}, true, nil
}

// FeedLiveRange reads one page of a snapshot span (after, to] (#670 §3.4): to nil is the open
// final span, read by FeedLiveInstances unchanged; to set adds the inclusive upper bound.
func (t *OrgTx) FeedLiveRange(ctx context.Context, rules []uuid.UUID, afterRule uuid.UUID, afterHash []byte, to *FeedKey, limit int) ([]InstanceRecord, error) {
	if to == nil {
		return t.FeedLiveInstances(ctx, rules, afterRule, afterHash, limit)
	}
	if afterHash == nil {
		afterHash = []byte{}
	}
	toHash := to.LabelsHash
	rows, err := t.q.FeedLiveRange(ctx, dbgen.FeedLiveRangeParams{OrgID: pgUUID(t.org), RuleIds: feedRuleIDs(rules), AfterRule: pgUUID(afterRule),
		AfterHash: afterHash, ToRule: pgUUID(to.Rule), ToHash: toHash[:], Lim: limit32(limit)})
	if err != nil {
		return nil, fmt.Errorf("store: feed live range: %w", err)
	}
	out := make([]InstanceRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, feedRecord(dbgen.FeedLiveInstancesRow(r)))
	}
	return t.named(ctx, out)
}
