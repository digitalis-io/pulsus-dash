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
	Name  string // By's, when it is a user's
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
		out[i] = eventRule(r)
	}
	return out, nil
}

// EventRuleByUID is the rule with the uid, deleted or not, or core.ErrNotFound.
func (t *OrgTx) EventRuleByUID(ctx context.Context, uid string) (EventRule, error) {
	rows, err := t.q.EventRuleByUID(ctx, dbgen.EventRuleByUIDParams{OrgID: pgUUID(t.org), Uid: uid})
	if err != nil {
		return EventRule{}, fmt.Errorf("store: event rule: %w", err)
	}
	if len(rows) == 0 {
		return EventRule{}, core.ErrNotFound
	}
	return eventRule(dbgen.EventRulesRow(rows[0])), nil
}

func eventRule(r dbgen.EventRulesRow) EventRule {
	id := uuid.UUID(r.ID.Bytes)
	return EventRule{ID: id, UID: r.Uid, Title: r.Title, Paused: r.Paused, DeletedAt: tsPtr(r.DeletedAt), LastEvalAt: tsPtr(r.LastEvalAt),
		CreatedAt: r.CreatedAt.Time.UTC(), ResumedAt: tsPtr(r.ResumedAt), HeadVersion: r.HeadVersion, Interval: r.Interval, Severity: r.Severity,
		Authz: core.RuleAuthzRef{ID: id, UID: r.Uid, OwnerTeam: r.OwnerTeam, Deleted: r.DeletedAt.Valid}}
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
	by := make([]*uuid.UUID, len(rows))
	for i, r := range rows {
		by[i] = uuidPtr(r.ActorID)
	}
	names, err := t.UserNames(ctx, by...)
	if err != nil {
		return nil, err
	}
	out := make(map[int]EventAck, len(rows))
	for i, r := range rows {
		a := EventAck{At: r.At.Time.UTC(), Acked: r.Acked, By: by[i]}
		if a.By != nil {
			a.Name = names[*a.By]
		}
		out[int(r.Ord)-1] = a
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
	out := make([]InstanceRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, InstanceRecord{Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash), State: r.State, StateSince: r.StateSince.Time.UTC(),
			Flags: r.Flags, AckedBy: uuidPtr(r.AckedBy), AckedAt: tsPtr(r.AckedAt), Episode: r.Episode, AckedEpisode: i8Ptr(r.AckedEpisode)})
	}
	return t.byKey(ctx, out)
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

// EventAt is what the stored rows say of an instance at a time: Row began its state (zero At: no visible
// row at or before the time), else Next is the first state row after it and From the state before that,
// else Since and State are the instance's own row (nil: it has none).
type EventAt struct {
	Row   EventRow
	Next  *time.Time
	From  string
	Since *time.Time
	State string
}

// EventAt reads the instance's state at at.
func (t *OrgTx) EventAt(ctx context.Context, key core.InstanceKey, at time.Time) (EventAt, error) {
	r, err := t.q.EventAt(ctx, dbgen.EventAtParams{OrgID: pgUUID(t.org), RuleID: pgUUID(key.Rule), LabelsHash: key.LabelsHash[:], At: stamp(at)})
	if err != nil {
		return EventAt{}, fmt.Errorf("store: event at: %w", err)
	}
	out := EventAt{Row: EventRow{Key: key, State: r.StartState, Severity: r.Severity, Value: f8Ptr(r.Value), Threshold: f8Ptr(r.Threshold),
		RuleVersion: r.RuleVersion, Labels: []byte(r.Labels)}, Next: tsPtr(r.NextAt), From: r.NextFrom, Since: tsPtr(r.Since), State: r.State}
	if r.StartAt.Valid {
		out.Row.At, out.Row.ID = r.StartAt.Time.UTC(), uuid.UUID(r.StartID.Bytes)
	}
	return out, nil
}

// EventBeside is an instance's rows around a run: the state row before it, the active one before it, the
// oldest visible state row up to it, the active one after it and the next in its own state.
type EventBeside struct {
	Before                           *time.Time
	BeforeState                      string
	Previous, Oldest, Next, NextSame *time.Time
}

// EventBeside reads the rows around the run in state that began at start.
func (t *OrgTx) EventBeside(ctx context.Context, key core.InstanceKey, state string, start time.Time) (EventBeside, error) {
	r, err := t.q.EventBeside(ctx, dbgen.EventBesideParams{OrgID: pgUUID(t.org), RuleID: pgUUID(key.Rule), LabelsHash: key.LabelsHash[:],
		StartAt: stamp(start), State: state})
	if err != nil {
		return EventBeside{}, fmt.Errorf("store: beside an event: %w", err)
	}
	return EventBeside{Before: tsPtr(r.BeforeAt), BeforeState: r.BeforeState, Previous: tsPtr(r.PreviousAt), Oldest: tsPtr(r.OldestAt),
		Next: tsPtr(r.NextAt), NextSame: tsPtr(r.NextSameAt)}, nil
}

// EventLogFilter is the rows of a run: the evaluator's in [From, End] and the acks that name a start in
// [SinceFrom, SinceTo], at most Limit.
type EventLogFilter struct {
	Key                core.InstanceKey
	From               time.Time
	End                *time.Time
	SinceFrom, SinceTo time.Time
	Limit              int
}

// EventLog reads a run's rows, newest first.
func (t *OrgTx) EventLog(ctx context.Context, f EventLogFilter) ([]TransitionRecord, error) {
	rows, err := t.q.EventLog(ctx, dbgen.EventLogParams{OrgID: pgUUID(t.org), RuleID: pgUUID(f.Key.Rule), LabelsHash: f.Key.LabelsHash[:],
		LogFrom: stamp(f.From), SinceFrom: stamp(f.SinceFrom), SinceTo: stamp(f.SinceTo), EndAt: nullStamp(f.End), Lim: limit32(f.Limit)})
	if err != nil {
		return nil, fmt.Errorf("store: event log: %w", err)
	}
	out := make([]TransitionRecord, len(rows))
	for i, r := range rows {
		out[i] = transitionRecord(dbgen.RuleTransitionsRow(r))
	}
	return t.namedTransitions(ctx, out)
}

// EventPanel is a panel that a rule is linked to.
type EventPanel struct{ BoardUID, BoardTitle, PanelID, PanelTitle string }

// EventPanels reads the linked panels of a rule that are still there.
func (t *OrgTx) EventPanels(ctx context.Context, rule uuid.UUID) ([]EventPanel, error) {
	rows, err := t.q.EventPanels(ctx, dbgen.EventPanelsParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule)})
	if err != nil {
		return nil, fmt.Errorf("store: event panels: %w", err)
	}
	out := make([]EventPanel, len(rows))
	for i, r := range rows {
		out[i] = EventPanel{BoardUID: r.BoardUid, BoardTitle: r.BoardTitle, PanelID: r.PanelID, PanelTitle: r.PanelTitle}
	}
	return out, nil
}

// EventNotificationFilter selects a page of a run's messages: the run is in State from Start (to End, nil
// while it runs), and the instance's next run in State began at Next (nil: none has).
type EventNotificationFilter struct {
	Key       core.InstanceKey
	State     string
	Start     time.Time
	End, Next *time.Time
	Damping   bool
	Before    NotificationPos
	Limit     int
}

// EventNotifications reads a page of a run's messages, newest first.
func (t *OrgTx) EventNotifications(ctx context.Context, f EventNotificationFilter) ([]NotificationRecord, error) {
	before := f.Before.LabelsHash
	if before == nil {
		before = []byte{}
	}
	rows, err := t.q.EventNotifications(ctx, dbgen.EventNotificationsParams{OrgID: pgUUID(t.org), RuleID: pgUUID(f.Key.Rule),
		LabelsHash: f.Key.LabelsHash[:], State: f.State, StartAt: stamp(f.Start), EndAt: nullStamp(f.End), NextAt: nullStamp(f.Next), Damping: f.Damping,
		BeforeAt: ts(f.Before.At), BeforeJob: pgUUID(f.Before.Job), BeforeHash: before, BeforeStarts: ts(f.Before.StartsAt), Lim: limit32(f.Limit)})
	if err != nil {
		return nil, fmt.Errorf("store: event notifications: %w", err)
	}
	out := make([]NotificationRecord, len(rows))
	for i, r := range rows {
		out[i] = notificationRecord(dbgen.RuleNotificationsRow(r))
	}
	return out, nil
}

// JobEnd is what is known of a notification job beyond its outcome: the reason and text of the decision
// that ended it ("": none did), whether a try of it has no known outcome, and whether it is held now.
type JobEnd struct {
	Reason, Text  string
	Unknown, Held bool
}

// JobEnds reads the jobs of rows, by job; heldFor is the last_error of a held one.
func (t *OrgTx) JobEnds(ctx context.Context, rows []NotificationRecord, heldFor string) (map[uuid.UUID]JobEnd, error) {
	if len(rows) == 0 {
		return nil, nil
	}
	p := dbgen.JobEndsParams{OrgID: pgUUID(t.org), HeldFor: heldFor}
	for _, r := range rows {
		p.JobIds, p.MadeAts, p.FinishedAts = append(p.JobIds, pgUUID(r.Job)), append(p.MadeAts, stamp(r.At)), append(p.FinishedAts, nullStamp(r.FinishedAt))
	}
	got, err := t.q.JobEnds(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: job ends: %w", err)
	}
	out := make(map[uuid.UUID]JobEnd, len(got))
	for _, r := range got {
		out[uuid.UUID(r.JobID.Bytes)] = JobEnd{Reason: r.Reason, Text: r.Error, Unknown: r.Unknown, Held: r.Held}
	}
	return out, nil
}

// StateRow is a state row's time and state.
type StateRow struct {
	At time.Time
	To string
}

// StatesBefore reads an instance's last state rows before at, newest first.
func (t *OrgTx) StatesBefore(ctx context.Context, key core.InstanceKey, at time.Time, lim int) ([]StateRow, error) {
	rows, err := t.q.StatesBefore(ctx, dbgen.StatesBeforeParams{OrgID: pgUUID(t.org), RuleID: pgUUID(key.Rule), LabelsHash: key.LabelsHash[:],
		BeforeAt: stamp(at), Lim: limit32(lim)})
	if err != nil {
		return nil, fmt.Errorf("store: states before: %w", err)
	}
	out := make([]StateRow, len(rows))
	for i, r := range rows {
		out[i] = StateRow{At: r.At.Time.UTC(), To: r.ToState}
	}
	return out, nil
}

// Told is a delivered message: when it was made and delivered, and the start it names. Over: people were
// told since that this alert was over.
type Told struct {
	At, Delivered, StartsAt time.Time
	Over                    bool
}

// LastTold reads the last delivered message that carried the instance in state as firing, made in [from,
// to) and naming a start in it; false: none.
func (t *OrgTx) LastTold(ctx context.Context, key core.InstanceKey, state string, from, to time.Time) (Told, bool, error) {
	rows, err := t.q.LastTold(ctx, dbgen.LastToldParams{OrgID: pgUUID(t.org), RuleID: pgUUID(key.Rule), LabelsHash: key.LabelsHash[:], State: state,
		FromAt: stamp(from), ToAt: stamp(to)})
	if err != nil {
		return Told{}, false, fmt.Errorf("store: last told: %w", err)
	}
	if len(rows) == 0 {
		return Told{}, false, nil
	}
	return Told{At: rows[0].At.Time.UTC(), Delivered: rows[0].DeliveredAt.Time.UTC(), StartsAt: rows[0].StartsAt.Time.UTC(),
		Over: rows[0].Over}, true, nil
}
