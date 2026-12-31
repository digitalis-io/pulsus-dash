package store

import (
	"context"
	"fmt"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The alert state and history statements (#576 part A, T11 §4.13.6): the reads of the history
// routes, each in the caller's organisation-bound snapshot, and the delivery worker's freeze of a
// notification job's membership. Every statement names org_id (T11-002).

// freezeChunk bounds the members written by one statement.
const freezeChunk = 1000

// HistoryRule is a rule as the history routes read it, deleted or not.
type HistoryRule struct {
	ID             uuid.UUID
	UID, Title     string
	Paused         bool
	Deleted        bool
	LastEvalAt     *time.Time
	LastEvalStatus string
}

// InstanceRecord is an alert_instances row of a live rule with the head's severity and
// annotations. Labels and Annotations are JSON objects.
type InstanceRecord struct {
	RuleUID                string
	RuleTitle              string // of the reads of one instance
	Rule                   uuid.UUID
	LabelsHash             [8]byte
	Labels                 []byte
	Placeholder            bool
	State                  string
	StateSince             time.Time
	ActiveAt, FiredAt      *time.Time
	ResolvedAt, LastEvalAt *time.Time
	LastValue              *float64
	Flags                  int16
	Data                   string
	EntityID, AckedBy      *uuid.UUID
	AckedByName            string // when it is a user's (names.go)
	AckedAt                *time.Time
	Severity               string
	Annotations            []byte
	// Episode is the instance's episode and AckedEpisode the episode its ack was written in (#640
	// §4.2): the ack is effective only while they are equal.
	Episode      int64
	AckedEpisode *int64
	// IncidentNumber is the number of the incident the instance is active in (the feed reads,
	// #695); nil for none or a read that does not name it.
	IncidentNumber *int64
}

// InstanceFilter selects a page of instances: the rule uids (none: every live rule), the states
// (nil: every state but normal), strictly after (AfterRule, AfterHash), at most Limit rows.
type InstanceFilter struct {
	RuleUIDs []string
	States   []string
	// Readable is the rules the caller may read (T11-024): the zero value scans none.
	Readable  core.RuleSet
	AfterRule uuid.UUID
	AfterHash []byte
	Limit     int
}

// TransitionRecord is an alert_transitions row as the history route shows it. Labels is JSON.
type TransitionRecord struct {
	At                      time.Time
	ID                      uuid.UUID
	LabelsHash              [8]byte
	Kind                    string
	From                    *string
	To                      string
	FlagsBefore, FlagsAfter int16
	RuleVersion             int64
	Severity, DataStatus    string
	Value, Threshold        *float64
	EntityID                *uuid.UUID
	ActorKind               *string
	ActorID                 *uuid.UUID
	ActorName               string // when it is a user's (names.go)
	Labels                  []byte
}

// TransitionFilter selects a batch of a rule's transitions in [From, To), newest first, strictly
// before (BeforeAt, BeforeID); one instance when LabelsHash is set.
type TransitionFilter struct {
	Rule       uuid.UUID
	LabelsHash *[8]byte
	From, To   time.Time
	BeforeAt   time.Time
	BeforeID   uuid.UUID
	Limit      int
}

// NotificationPos is a notification row's keyset position (rule_id is the filter's).
type NotificationPos struct {
	At         time.Time
	Job        uuid.UUID
	LabelsHash []byte
	StartsAt   time.Time
}

// NotificationRecord is an alert_notifications row with its job's log row and contact point.
type NotificationRecord struct {
	NotificationPos
	SentAs, AlertState, Reason      string
	RouteID                         string
	IntegrationUID, IntegrationKind string
	Outcome                         string
	Attempts, Truncated             int64
	FinishedAt                      *time.Time
	CPUID, CPName                   string
	CPDeleted                       bool
}

// NotificationFilter selects a page of a rule's notifications in [From, To), newest first,
// strictly before Before; one instance when LabelsHash is set.
type NotificationFilter struct {
	Rule       uuid.UUID
	LabelsHash *[8]byte
	From, To   time.Time
	Before     NotificationPos
	Limit      int
}

// AttemptRecord is one send of a job (a notification_deliveries row, attempt ≥ 1).
type AttemptRecord struct {
	At                      time.Time
	ID                      uuid.UUID
	Attempt                 int64
	Status                  string
	ResponseCode, LatencyMs *int64
	ErrorClass, Reason      string
}

// FrozenMember is one alert a frozen body carries.
type FrozenMember struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	StartsAt   time.Time
	SentAs     string // firing | resolved
	AlertState string // firing | nodata | error
}

// FrozenJob is what the freeze records of a notification job: its integration kind, route and
// reason, the payload's alert count, the alerts the body dropped, and the members it carries.
type FrozenJob struct {
	IntegrationKind, RouteID, Reason string
	Alerts, Truncated                int64
	Members                          []FrozenMember
}

// ToldAlert is one firing alert of a notification whose history is asked for (#783): its rule, its
// labels hash and the start of its current run.
type ToldAlert struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	RunStart   time.Time
	// Since, when set, leaves out the messages that were decided before it (ToldInGroup only).
	Since time.Time
}

func tsPtr(t pgtype.Timestamptz) *time.Time {
	if !t.Valid {
		return nil
	}
	v := t.Time.UTC()
	return &v
}

func uuidPtr(u pgtype.UUID) *uuid.UUID {
	if !u.Valid {
		return nil
	}
	v := uuid.UUID(u.Bytes)
	return &v
}

func f8Ptr(f pgtype.Float8) *float64 {
	if !f.Valid {
		return nil
	}
	v := f.Float64
	return &v
}

func i8Ptr(i pgtype.Int8) *int64 {
	if !i.Valid {
		return nil
	}
	v := i.Int64
	return &v
}

func textPtr(s pgtype.Text) *string {
	if !s.Valid {
		return nil
	}
	v := s.String
	return &v
}

func hash8(b []byte) [8]byte {
	var out [8]byte
	copy(out[:], b)
	return out
}

func limit32(n int) int32 { return int32(min(max(n, 1), 1<<20)) } //nolint:gosec // clamped

// SetStatementTimeout sets statement_timeout for the rest of the transaction.
func (t *OrgTx) SetStatementTimeout(ctx context.Context, d time.Duration) error {
	if err := t.q.SetStatementTimeout(ctx, strconv.FormatInt(d.Milliseconds(), 10)); err != nil {
		return fmt.Errorf("store: statement timeout: %w", err)
	}
	return nil
}

// RuleAnyByUID reads a rule by uid, deleted or not, or core.ErrNotFound.
func (t *OrgTx) RuleAnyByUID(ctx context.Context, uid string) (HistoryRule, error) {
	r, err := t.q.RuleAnyByUID(ctx, dbgen.RuleAnyByUIDParams{OrgID: pgUUID(t.org), Uid: uid})
	if err != nil {
		return HistoryRule{}, notFound("rule by uid", err)
	}
	return HistoryRule{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Title: r.Title, Paused: r.Paused, Deleted: r.Deleted,
		LastEvalAt: tsPtr(r.LastEvalAt), LastEvalStatus: r.LastEvalStatus}, nil
}

func instanceRecord(r dbgen.GetInstanceRow) InstanceRecord {
	return InstanceRecord{RuleUID: r.Uid, RuleTitle: r.Title, Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash), Labels: []byte(r.Labels),
		Placeholder: r.IsPlaceholder, State: r.State, StateSince: r.StateSince.Time.UTC(), ActiveAt: tsPtr(r.ActiveAt),
		FiredAt: tsPtr(r.FiredAt), ResolvedAt: tsPtr(r.ResolvedAt), LastEvalAt: tsPtr(r.LastEvalAt), LastValue: f8Ptr(r.LastValue),
		Flags: r.Flags, Data: r.Data, EntityID: uuidPtr(r.EntityID), AckedBy: uuidPtr(r.AckedBy), AckedAt: tsPtr(r.AckedAt),
		Severity: r.Severity, Annotations: []byte(r.Annotations), Episode: r.Episode, AckedEpisode: i8Ptr(r.AckedEpisode)}
}

// InstanceScanRow is one row of the instance scan: an instance's key and its labels (JSON).
type InstanceScanRow struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	Labels     []byte
}

// RuleDisplay is a rule's title and its head's severity and annotations (JSON), read once per rule.
type RuleDisplay struct {
	Title       string
	Severity    string
	Annotations []byte
	// Authz is the rule as the read's snapshot saw it: its head's owner team (#530).
	Authz core.RuleAuthzRef
}

// InstanceKeys reads one batch of the instance scan of live rules in (rule_id, labels_hash) order:
// keys and labels only.
func (t *OrgTx) InstanceKeys(ctx context.Context, f InstanceFilter) ([]InstanceScanRow, error) {
	uids := f.RuleUIDs
	if uids == nil {
		uids = []string{}
	}
	after := f.AfterHash
	if after == nil {
		after = []byte{}
	}
	var rows []dbgen.InstanceKeysRow
	var err error
	readAll, readIDs, readTeams, err := readSet(f.Readable)
	if err != nil {
		return nil, err
	}
	if f.States == nil {
		var rs []dbgen.ActiveInstanceKeysRow
		rs, err = t.q.ActiveInstanceKeys(ctx, dbgen.ActiveInstanceKeysParams{OrgID: pgUUID(t.org), RuleUids: uids, ReadAll: readAll, ReadIds: readIDs, ReadTeams: readTeams,
			AfterRule: pgUUID(f.AfterRule), AfterHash: after, Lim: limit32(f.Limit)})
		for _, r := range rs {
			rows = append(rows, dbgen.InstanceKeysRow(r))
		}
	} else {
		rows, err = t.q.InstanceKeys(ctx, dbgen.InstanceKeysParams{OrgID: pgUUID(t.org), RuleUids: uids, States: f.States, ReadAll: readAll, ReadIds: readIDs, ReadTeams: readTeams,
			AfterRule: pgUUID(f.AfterRule), AfterHash: after, Lim: limit32(f.Limit)})
	}
	if err != nil {
		return nil, fmt.Errorf("store: instance keys: %w", err)
	}
	out := make([]InstanceScanRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, InstanceScanRow{Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash), Labels: []byte(r.Labels)})
	}
	return out, nil
}

// InstancesByKeys reads the display fields of the given instances of live rules (no labels,
// severity or annotations), by key; an instance gone meanwhile is absent.
func (t *OrgTx) InstancesByKeys(ctx context.Context, keys []core.InstanceKey) (map[core.InstanceKey]InstanceRecord, error) {
	p := dbgen.InstancesByKeysParams{OrgID: pgUUID(t.org), RuleIds: make([]pgtype.UUID, len(keys)), LabelsHashes: make([][]byte, len(keys))}
	for i, k := range keys {
		lh := k.LabelsHash
		p.RuleIds[i], p.LabelsHashes[i] = pgUUID(k.Rule), lh[:]
	}
	rows, err := t.q.InstancesByKeys(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: instances by keys: %w", err)
	}
	out := make([]InstanceRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, InstanceRecord{RuleUID: r.Uid, Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash), Placeholder: r.IsPlaceholder,
			State: r.State, StateSince: r.StateSince.Time.UTC(), ActiveAt: tsPtr(r.ActiveAt), FiredAt: tsPtr(r.FiredAt),
			ResolvedAt: tsPtr(r.ResolvedAt), LastEvalAt: tsPtr(r.LastEvalAt), LastValue: f8Ptr(r.LastValue), Flags: r.Flags, Data: r.Data,
			EntityID: uuidPtr(r.EntityID), AckedBy: uuidPtr(r.AckedBy), AckedAt: tsPtr(r.AckedAt), Episode: r.Episode,
			AckedEpisode: i8Ptr(r.AckedEpisode)})
	}
	return t.byKey(ctx, out)
}

// RuleDisplays reads the title, head severity and annotations of the given rules.
func (t *OrgTx) RuleDisplays(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]RuleDisplay, error) {
	pids := make([]pgtype.UUID, len(ids))
	for i, id := range ids {
		pids[i] = pgUUID(id)
	}
	rows, err := t.q.RuleDisplay(ctx, dbgen.RuleDisplayParams{OrgID: pgUUID(t.org), RuleIds: pids})
	if err != nil {
		return nil, fmt.Errorf("store: rule display: %w", err)
	}
	out := make(map[uuid.UUID]RuleDisplay, len(rows))
	for _, r := range rows {
		out[uuid.UUID(r.ID.Bytes)] = RuleDisplay{Title: r.Title, Severity: r.Severity, Annotations: []byte(r.Annotations),
			Authz: core.RuleAuthzRef{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, OwnerTeam: r.OwnerTeam, Deleted: r.Deleted}}
	}
	return out, nil
}

// Instance reads one instance of a live rule, or core.ErrNotFound.
func (t *OrgTx) Instance(ctx context.Context, rule uuid.UUID, lh [8]byte) (InstanceRecord, error) {
	r, err := t.q.GetInstance(ctx, dbgen.GetInstanceParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), LabelsHash: lh[:]})
	if err != nil {
		return InstanceRecord{}, notFound("instance", err)
	}
	out := instanceRecord(r)
	return out, t.nameAcks(ctx, []*InstanceRecord{&out})
}

func transitionRecord(r dbgen.RuleTransitionsRow) TransitionRecord {
	return TransitionRecord{At: r.At.Time.UTC(), ID: uuid.UUID(r.ID.Bytes), LabelsHash: hash8(r.LabelsHash), Kind: r.Kind,
		From: textPtr(r.FromState), To: r.ToState, FlagsBefore: r.FlagsBefore, FlagsAfter: r.FlagsAfter, RuleVersion: r.RuleVersion,
		Severity: r.Severity, DataStatus: r.DataStatus, Value: f8Ptr(r.Value), Threshold: f8Ptr(r.Threshold),
		EntityID: uuidPtr(r.EntityID), ActorKind: textPtr(r.ActorKind), ActorID: uuidPtr(r.ActorID), Labels: []byte(r.Labels)}
}

// Transitions reads a page of a rule's (or one instance's) transitions, newest first.
func (t *OrgTx) Transitions(ctx context.Context, f TransitionFilter) ([]TransitionRecord, error) {
	var rows []dbgen.RuleTransitionsRow
	if f.LabelsHash != nil {
		rs, err := t.q.InstanceTransitions(ctx, dbgen.InstanceTransitionsParams{OrgID: pgUUID(t.org), RuleID: pgUUID(f.Rule),
			LabelsHash: f.LabelsHash[:], FromAt: ts(f.From), ToAt: ts(f.To), BeforeAt: ts(f.BeforeAt),
			BeforeID: pgUUID(f.BeforeID), Lim: limit32(f.Limit)})
		if err != nil {
			return nil, fmt.Errorf("store: instance transitions: %w", err)
		}
		rows = make([]dbgen.RuleTransitionsRow, 0, len(rs))
		for _, r := range rs {
			rows = append(rows, dbgen.RuleTransitionsRow(r))
		}
	} else {
		var err error
		rows, err = t.q.RuleTransitions(ctx, dbgen.RuleTransitionsParams{OrgID: pgUUID(t.org), RuleID: pgUUID(f.Rule),
			FromAt: ts(f.From), ToAt: ts(f.To), BeforeAt: ts(f.BeforeAt), BeforeID: pgUUID(f.BeforeID), Lim: limit32(f.Limit)})
		if err != nil {
			return nil, fmt.Errorf("store: rule transitions: %w", err)
		}
	}
	out := make([]TransitionRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, transitionRecord(r))
	}
	return t.namedTransitions(ctx, out)
}

// HistorySummary is the window's summary counts (§3.3, #640 §4.4): entries into firing, flap
// onsets, the firing episodes started in the window and first acked in it, and their mean time to
// acknowledge in ms (0 when none).
type HistorySummary struct {
	Fired, Flaps, Acked, MttaMs int64
}

// HistorySummary counts the window's entries into firing, flap onsets and acked episodes (§3.3).
func (t *OrgTx) HistorySummary(ctx context.Context, rule uuid.UUID, lh *[8]byte, from, to time.Time) (HistorySummary, error) {
	p := dbgen.RuleHistorySummaryParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), FromAt: ts(from), ToAt: ts(to)}
	if lh != nil {
		p.LabelsHash = lh[:]
	}
	r, err := t.q.RuleHistorySummary(ctx, p)
	if err != nil {
		return HistorySummary{}, fmt.Errorf("store: history summary: %w", err)
	}
	return HistorySummary{Fired: r.Fired, Flaps: r.Flaps, Acked: r.Acked, MttaMs: r.MttaMs}, nil
}

func notificationRecord(r dbgen.RuleNotificationsRow) NotificationRecord {
	return NotificationRecord{NotificationPos: NotificationPos{At: r.At.Time.UTC(), Job: uuid.UUID(r.JobID.Bytes), LabelsHash: r.LabelsHash,
		StartsAt: r.StartsAt.Time.UTC()}, SentAs: r.SentAs, AlertState: r.AlertState, Reason: r.Reason, RouteID: r.RouteID,
		IntegrationUID: r.IntegrationUid, IntegrationKind: r.IntegrationKind, Outcome: r.Outcome, Attempts: r.Attempts,
		Truncated: r.Truncated, FinishedAt: tsPtr(r.FinishedAt), CPUID: r.CpUid, CPName: r.CpName, CPDeleted: r.CpDeleted}
}

// Notifications reads a page of a rule's (or one instance's) notifications, newest first.
func (t *OrgTx) Notifications(ctx context.Context, f NotificationFilter) ([]NotificationRecord, error) {
	before := f.Before.LabelsHash
	if before == nil {
		before = []byte{}
	}
	var rows []dbgen.RuleNotificationsRow
	if f.LabelsHash != nil {
		rs, err := t.q.InstanceNotifications(ctx, dbgen.InstanceNotificationsParams{OrgID: pgUUID(t.org), RuleID: pgUUID(f.Rule),
			LabelsHash: f.LabelsHash[:], FromAt: ts(f.From), ToAt: ts(f.To), BeforeAt: ts(f.Before.At), BeforeJob: pgUUID(f.Before.Job),
			BeforeHash: before, BeforeStarts: ts(f.Before.StartsAt), Lim: limit32(f.Limit)})
		if err != nil {
			return nil, fmt.Errorf("store: instance notifications: %w", err)
		}
		rows = make([]dbgen.RuleNotificationsRow, 0, len(rs))
		for _, r := range rs {
			rows = append(rows, dbgen.RuleNotificationsRow(r))
		}
	} else {
		var err error
		rows, err = t.q.RuleNotifications(ctx, dbgen.RuleNotificationsParams{OrgID: pgUUID(t.org), RuleID: pgUUID(f.Rule),
			FromAt: ts(f.From), ToAt: ts(f.To), BeforeAt: ts(f.Before.At), BeforeJob: pgUUID(f.Before.Job), BeforeHash: before,
			BeforeStarts: ts(f.Before.StartsAt), Lim: limit32(f.Limit)})
		if err != nil {
			return nil, fmt.Errorf("store: rule notifications: %w", err)
		}
	}
	out := make([]NotificationRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, notificationRecord(r))
	}
	return out, nil
}

// LastNotification reads an instance's newest notification; false when it has none.
func (t *OrgTx) LastNotification(ctx context.Context, rule uuid.UUID, lh [8]byte) (NotificationRecord, bool, error) {
	rows, err := t.q.LastInstanceNotification(ctx, dbgen.LastInstanceNotificationParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule),
		LabelsHash: lh[:]})
	if err != nil {
		return NotificationRecord{}, false, fmt.Errorf("store: last notification: %w", err)
	}
	if len(rows) == 0 {
		return NotificationRecord{}, false, nil
	}
	return notificationRecord(dbgen.RuleNotificationsRow(rows[0])), true, nil
}

// JobLogAt reads the time of a job's log row; false when the job has none (a test send, a job
// never frozen, an unknown job).
func (t *OrgTx) JobLogAt(ctx context.Context, job uuid.UUID) (time.Time, bool, error) {
	rows, err := t.q.JobLogAt(ctx, dbgen.JobLogAtParams{OrgID: pgUUID(t.org), JobID: pgUUID(job)})
	if err != nil {
		return time.Time{}, false, fmt.Errorf("store: job log: %w", err)
	}
	if len(rows) == 0 {
		return time.Time{}, false, nil
	}
	return rows[0].Time.UTC(), true, nil
}

// JobAttempts reads a page of a job's sends from jobAt on, oldest first, strictly after
// (afterAt, afterID).
func (t *OrgTx) JobAttempts(ctx context.Context, job uuid.UUID, jobAt, afterAt time.Time, afterID uuid.UUID, limit int) ([]AttemptRecord, error) {
	rows, err := t.q.JobAttempts(ctx, dbgen.JobAttemptsParams{OrgID: pgUUID(t.org), JobID: pgUUID(job), JobAt: ts(jobAt),
		AfterAt: ts(afterAt), AfterID: pgUUID(afterID), Lim: limit32(limit)})
	if err != nil {
		return nil, fmt.Errorf("store: job attempts: %w", err)
	}
	out := make([]AttemptRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, AttemptRecord{At: r.At.Time.UTC(), ID: uuid.UUID(r.ID.Bytes), Attempt: r.Attempt, Status: r.Status,
			ResponseCode: i8Ptr(r.ResponseCode), LatencyMs: i8Ptr(r.LatencyMs), ErrorClass: r.ErrorClass, Reason: r.Reason})
	}
	return out, nil
}

// FreezeMembership writes a notification job's log row and its members (§4.3), in the
// transaction that froze its body. A test job, or a job whose log row exists, writes nothing.
func (t *OrgTx) FreezeMembership(ctx context.Context, job uuid.UUID, f FrozenJob) error {
	n, err := t.q.FreezeJobLog(ctx, dbgen.FreezeJobLogParams{OrgID: pgUUID(t.org), JobID: pgUUID(job), IntegrationKind: f.IntegrationKind,
		RouteID: f.RouteID, Reason: f.Reason, Alerts: f.Alerts, Truncated: f.Truncated})
	if err != nil {
		return fmt.Errorf("store: freeze job log: %w", err)
	}
	if n == 0 {
		return nil
	}
	for lo := 0; lo < len(f.Members); lo += freezeChunk {
		ms := f.Members[lo:min(lo+freezeChunk, len(f.Members))]
		p := dbgen.FreezeMembersParams{OrgID: pgUUID(t.org), JobID: pgUUID(job), RuleIds: make([]pgtype.UUID, len(ms)),
			LabelsHashes: make([][]byte, len(ms)), StartsAts: make([]pgtype.Timestamptz, len(ms)), SentAs: make([]string, len(ms)),
			AlertStates: make([]string, len(ms))}
		for i, m := range ms {
			lh := m.LabelsHash
			p.RuleIds[i], p.LabelsHashes[i], p.StartsAts[i], p.SentAs[i], p.AlertStates[i] = pgUUID(m.Rule), lh[:], ts(m.StartsAt), m.SentAs, m.AlertState
		}
		if _, err := t.q.FreezeMembers(ctx, p); err != nil {
			return fmt.Errorf("store: freeze members: %w", err)
		}
	}
	return nil
}

// ToldAlerts reports, by index of as, whether a delivered body of the integration carried the alert
// as firing in its current run (#783).
func (t *OrgTx) ToldAlerts(ctx context.Context, cp uuid.UUID, integration string, as []ToldAlert) ([]bool, error) {
	told := make([]bool, len(as))
	if len(as) == 0 {
		return told, nil
	}
	p := dbgen.ToldAlertsParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), IntegrationUid: integration, RuleIds: make([]pgtype.UUID, len(as)),
		LabelsHashes: make([][]byte, len(as)), RunStarts: make([]pgtype.Timestamptz, len(as))}
	for i := range as {
		p.RuleIds[i], p.LabelsHashes[i], p.RunStarts[i] = pgUUID(as[i].Rule), as[i].LabelsHash[:], ts(as[i].RunStart)
	}
	ords, err := t.q.ToldAlerts(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: told alerts: %w", err)
	}
	for _, o := range ords {
		told[o-1] = true
	}
	return told, nil
}

// ToldInGroup is ToldAlerts for one group (#757): only delivered messages of the group whose key's SHA-256 is group count, and for an alert with
// Since those that were decided since.
func (t *OrgTx) ToldInGroup(ctx context.Context, cp uuid.UUID, integration string, group [32]byte, as []ToldAlert) ([]bool, error) {
	told := make([]bool, len(as))
	if len(as) == 0 {
		return told, nil
	}
	p := dbgen.ToldInGroupParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), IntegrationUid: integration, GroupKey: group[:]}
	since := as[0].RunStart
	for i := range as {
		if as[i].RunStart.Before(since) {
			since = as[i].RunStart
		}
		p.RuleIds, p.LabelsHashes = append(p.RuleIds, pgUUID(as[i].Rule)), append(p.LabelsHashes, as[i].LabelsHash[:])
		p.RunStarts = append(p.RunStarts, ts(as[i].RunStart))
		p.ToldSinces = append(p.ToldSinces, pgtype.Timestamptz{Time: as[i].Since, Valid: !as[i].Since.IsZero()})
	}
	p.Since = ts(since)
	ords, err := t.q.ToldInGroup(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: told in group: %w", err)
	}
	for _, o := range ords {
		told[o-1] = true
	}
	return told, nil
}

// CollectedAlert is an alert as a digest's member has it (#789): its rule and labels_hash, the state it is or was
// active in, its start, whether it has ended, its group (the SHA-256 of the group key), and the time after
// which a message must have been queued to be newer.
type CollectedAlert struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	State      string
	StartsAt   time.Time
	Ended      bool
	Group      [32]byte
	Since      time.Time
}

// ToldSince reports, by index, which of as a later message to the contact point's integration told (#789): delivered, of
// the alert's group, queued after its Since, with at most named alerts, and with something at least as new about
// the alert.
func (t *OrgTx) ToldSince(ctx context.Context, cp uuid.UUID, integration string, named int64, as []CollectedAlert) ([]bool, error) {
	told := make([]bool, len(as))
	if len(as) == 0 {
		return told, nil
	}
	p := dbgen.ToldSinceParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), IntegrationUid: integration, Named: named}
	for i := range as {
		a := &as[i]
		p.RuleIds, p.LabelsHashes, p.States = append(p.RuleIds, pgUUID(a.Rule)), append(p.LabelsHashes, a.LabelsHash[:]), append(p.States, a.State)
		p.StartsAts, p.Ended = append(p.StartsAts, ts(a.StartsAt)), append(p.Ended, a.Ended)
		p.GroupKeys, p.Sinces = append(p.GroupKeys, a.Group[:]), append(p.Sinces, ts(a.Since))
	}
	ords, err := t.q.ToldSince(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: told since: %w", err)
	}
	for _, o := range ords {
		told[o-1] = true
	}
	return told, nil
}
