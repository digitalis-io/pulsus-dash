package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The pipeline-health watchdog's statements (#577 part A, T11 §4.6, ADR-0078). Every method but
// Db.MarkLeaderVacancy (db.go) runs in an organisation-bound transaction (RLS) and names org_id
// explicitly (T11-002).

// PipelineOrgState is the organisation's locked watchdog row.
type PipelineOrgState struct {
	CheckedAt   *time.Time
	FallbackUID string
	FallbackGen int64
	Blocked     string
	Now         time.Time
}

func optTime(t pgtype.Timestamptz) *time.Time {
	if !t.Valid || t.InfinityModifier != pgtype.Finite {
		return nil
	}
	v := t.Time.UTC()
	return &v
}

func optTS(t *time.Time) pgtype.Timestamptz {
	if t == nil {
		return pgtype.Timestamptz{}
	}
	return ts(*t)
}

// LockPipelineOrg creates the organisation's watchdog row if needed and locks it FOR UPDATE SKIP
// LOCKED; ok is false when another replica holds it.
func (t *OrgTx) LockPipelineOrg(ctx context.Context) (PipelineOrgState, bool, error) {
	if err := t.q.EnsurePipelineOrg(ctx, pgUUID(t.org)); err != nil {
		return PipelineOrgState{}, false, fmt.Errorf("store: pipeline state: %w", err)
	}
	r, err := t.q.LockPipelineOrg(ctx, pgUUID(t.org))
	if errors.Is(err, pgx.ErrNoRows) {
		return PipelineOrgState{}, false, nil
	}
	if err != nil {
		return PipelineOrgState{}, false, fmt.Errorf("store: pipeline lock: %w", err)
	}
	return PipelineOrgState{CheckedAt: optTime(r.CheckedAt), FallbackUID: r.FallbackUid, FallbackGen: r.FallbackGeneration, Blocked: r.Blocked, Now: pgTime(r.PgNow).UTC()}, true, nil
}

// StampPipelineAttempt records a visit attempt (attempted_at = now(), the watchdog's visit order),
// creating the organisation's watchdog row if needed. held is true, and nothing is stamped, when
// another replica holds the row.
func (t *OrgTx) StampPipelineAttempt(ctx context.Context) (held bool, err error) {
	if err := t.q.EnsurePipelineOrg(ctx, pgUUID(t.org)); err != nil {
		return false, fmt.Errorf("store: pipeline state: %w", err)
	}
	n, err := t.q.StampPipelineAttempt(ctx, pgUUID(t.org))
	if err != nil {
		return false, fmt.Errorf("store: pipeline attempt: %w", err)
	}
	return n == 0, nil
}

// FinishPipelineOrg records the pass: checked_at = now(), the fallback the lanes belong to and why
// nothing is sent ("" for NULL).
func (t *OrgTx) FinishPipelineOrg(ctx context.Context, fallbackUID string, fallbackGen int64, blocked string) error {
	gen := pgtype.Int8{Int64: fallbackGen, Valid: fallbackUID != ""}
	if err := t.q.FinishPipelineOrg(ctx, dbgen.FinishPipelineOrgParams{FallbackUid: optText(fallbackUID), FallbackGeneration: gen, Blocked: optText(blocked),
		OrgID: pgUUID(t.org)}); err != nil {
		return fmt.Errorf("store: pipeline finish: %w", err)
	}
	return nil
}

// PipelineLeader is the alerting/leader lease: its token, whether it is live and the leader gap.
type PipelineLeader struct {
	Token int64
	Live  bool
	Gap   time.Duration
}

// PipelineLeader reads the lease and the leader gap (always finite).
func (t *OrgTx) PipelineLeader(ctx context.Context) (PipelineLeader, error) {
	r, err := t.q.PipelineLeader(ctx)
	if err != nil {
		return PipelineLeader{}, fmt.Errorf("store: pipeline leader: %w", err)
	}
	return PipelineLeader{Token: r.Fencing, Live: r.Live, Gap: time.Duration(r.GapMs) * time.Millisecond}, nil
}

// PipelineRule is a live rule as the watchdog reads it; Interval is the head spec's text.
type PipelineRule struct {
	ID                               uuid.UUID
	UID, Interval                    string
	Paused                           bool
	LastEvalAt, CreatedAt, ResumedAt *time.Time
}

// PipelineRules reads the live rules.
func (t *OrgTx) PipelineRules(ctx context.Context) ([]PipelineRule, error) {
	rows, err := t.q.PipelineRules(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: pipeline rules: %w", err)
	}
	out := make([]PipelineRule, 0, len(rows))
	for _, r := range rows {
		out = append(out, PipelineRule{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Interval: r.Interval, Paused: r.Paused,
			LastEvalAt: optTime(r.LastEvalAt), CreatedAt: optTime(r.CreatedAt), ResumedAt: optTime(r.ResumedAt)})
	}
	return out, nil
}

// PipelineDispatch is the outbox's oldest pending event (nil: none) and the dispatcher's progress
// stamp (nil members: NULL or no row).
type PipelineDispatch struct {
	OutboxOldest *time.Time
	Capable      *bool
	Token        *int64
	ProgressAt   *time.Time
}

// PipelineDispatch reads the outbox and the dispatcher's stamp.
func (t *OrgTx) PipelineDispatch(ctx context.Context) (PipelineDispatch, error) {
	var out PipelineDispatch
	oldest, err := t.q.PipelineOutboxOldest(ctx, pgUUID(t.org))
	if err != nil {
		return out, fmt.Errorf("store: pipeline outbox: %w", err)
	}
	out.OutboxOldest = optTime(oldest)
	rows, err := t.q.PipelineFlush(ctx, pgUUID(t.org))
	if err != nil {
		return out, fmt.Errorf("store: pipeline flush: %w", err)
	}
	if len(rows) == 1 {
		r := rows[0]
		if r.FlushStampCapable.Valid {
			out.Capable = &r.FlushStampCapable.Bool
		}
		if r.FlushProgressToken.Valid {
			out.Token = &r.FlushProgressToken.Int64
		}
		out.ProgressAt = optTime(r.FlushProgressAt)
	}
	return out, nil
}

// PipelineContactPoint is a live contact point: its integrations JSON and fallback flag.
type PipelineContactPoint struct {
	ID           uuid.UUID
	UID, Name    string
	Integrations []byte
	Delivery     []byte
	IsFallback   bool
	FallbackGen  int64
}

// PipelineContactPoints reads the live contact points.
func (t *OrgTx) PipelineContactPoints(ctx context.Context) ([]PipelineContactPoint, error) {
	rows, err := t.q.PipelineContactPoints(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: pipeline contact points: %w", err)
	}
	out := make([]PipelineContactPoint, 0, len(rows))
	for _, r := range rows {
		out = append(out, PipelineContactPoint{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Name: r.Name, Integrations: []byte(r.Integrations), Delivery: []byte(r.Delivery),
			IsFallback: r.IsFallback, FallbackGen: r.FallbackGeneration})
	}
	return out, nil
}

// IntegrationRef names an integration of a contact point.
type IntegrationRef struct {
	ContactPoint uuid.UUID
	UID          string
}

// PipelineIntegrationHealth reads every integration's consecutive failures and its outcomes
// strictly inside the last 15 minutes.
func (t *OrgTx) PipelineIntegrationHealth(ctx context.Context) (map[IntegrationRef]int64, map[IntegrationRef][]core.IntegrationOutcome, error) {
	hs, err := t.q.PipelineHealth(ctx, pgUUID(t.org))
	if err != nil {
		return nil, nil, fmt.Errorf("store: pipeline health: %w", err)
	}
	cons := make(map[IntegrationRef]int64, len(hs))
	for _, h := range hs {
		cons[IntegrationRef{uuid.UUID(h.ContactPointID.Bytes), h.IntegrationUid}] = h.ConsecutiveFailures
	}
	os, err := t.q.PipelineOutcomes(ctx, pgUUID(t.org))
	if err != nil {
		return nil, nil, fmt.Errorf("store: pipeline outcomes: %w", err)
	}
	outs := map[IntegrationRef][]core.IntegrationOutcome{}
	for _, o := range os {
		k := IntegrationRef{uuid.UUID(o.ContactPointID.Bytes), o.IntegrationUid}
		outs[k] = append(outs[k], core.IntegrationOutcome{At: pgTime(o.At).UTC(), Delivered: o.Outcome == "delivered"})
	}
	return cons, outs, nil
}

// PrunePipelineHealth deletes the outcomes older than keep and the runs of deleted contact points.
func (t *OrgTx) PrunePipelineHealth(ctx context.Context, keep time.Duration) error {
	if err := t.q.PrunePipelineOutcomes(ctx, dbgen.PrunePipelineOutcomesParams{OrgID: pgUUID(t.org), KeepS: int64(keep / time.Second)}); err != nil {
		return fmt.Errorf("store: prune pipeline outcomes: %w", err)
	}
	if err := t.q.PrunePipelineHealth(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: prune pipeline health: %w", err)
	}
	return nil
}

// PipelineAlertRow is a pipeline_alerts row; Detail is its JSON object of strings.
type PipelineAlertRow struct {
	Kind, Subject, State   string
	Episode                int64
	Since                  time.Time
	ClearSince, ResolvedAt *time.Time
	Detail                 map[string]string
}

func decodeDetail(s string) (map[string]string, error) {
	out := map[string]string{}
	if s == "" {
		return out, nil
	}
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		return nil, fmt.Errorf("store: pipeline alert detail: %w", err)
	}
	return out, nil
}

// PipelineAlerts reads the organisation's pipeline alerts.
func (t *OrgTx) PipelineAlerts(ctx context.Context) ([]PipelineAlertRow, error) {
	rows, err := t.q.PipelineAlerts(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: pipeline alerts: %w", err)
	}
	out := make([]PipelineAlertRow, 0, len(rows))
	for _, r := range rows {
		d, err := decodeDetail(r.Detail)
		if err != nil {
			return nil, err
		}
		out = append(out, PipelineAlertRow{Kind: r.Kind, Subject: r.Subject, Episode: r.Episode, State: r.State, Since: pgTime(r.Since).UTC(),
			ClearSince: optTime(r.ClearSince), ResolvedAt: optTime(r.ResolvedAt), Detail: d})
	}
	return out, nil
}

// UpsertPipelineAlert writes a pipeline alert row.
func (t *OrgTx) UpsertPipelineAlert(ctx context.Context, r PipelineAlertRow) error {
	detail := r.Detail
	if detail == nil {
		detail = map[string]string{}
	}
	b, err := json.Marshal(detail)
	if err != nil {
		return fmt.Errorf("store: pipeline alert detail: %w", err)
	}
	if err := t.q.UpsertPipelineAlert(ctx, dbgen.UpsertPipelineAlertParams{OrgID: pgUUID(t.org), Kind: r.Kind, Subject: r.Subject, Episode: r.Episode, State: r.State,
		Since: ts(r.Since), ClearSince: optTS(r.ClearSince), ResolvedAt: optTS(r.ResolvedAt), Detail: b}); err != nil {
		return fmt.Errorf("store: pipeline alert: %w", err)
	}
	return nil
}

// DeletePipelineAlert deletes a pipeline alert row.
func (t *OrgTx) DeletePipelineAlert(ctx context.Context, kind, subject string, episode int64) error {
	if err := t.q.DeletePipelineAlert(ctx, dbgen.DeletePipelineAlertParams{OrgID: pgUUID(t.org), Kind: kind, Subject: subject, Episode: episode}); err != nil {
		return fmt.Errorf("store: delete pipeline alert: %w", err)
	}
	return nil
}

// ShareFallback takes the fallback contact point FOR SHARE until COMMIT when a lane has a pending job
// (#817), and returns its id: before LockLaneJobs, so that the watchdog never waits for a save that
// waits for one of those jobs. uuid.Nil: nothing was taken.
func (t *OrgTx) ShareFallback(ctx context.Context) (uuid.UUID, error) {
	id, err := t.q.ShareFallback(ctx, pgUUID(t.org))
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, nil
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("store: share fallback: %w", err)
	}
	return uuid.UUID(id.Bytes), nil
}

// LockLaneJobs locks the lanes' pending jobs (FOR UPDATE SKIP LOCKED) and returns the ones it
// locked: the watchdog then never waits on a job row while it holds the lanes.
func (t *OrgTx) LockLaneJobs(ctx context.Context) (map[uuid.UUID]bool, error) {
	ids, err := t.q.LockLaneJobs(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: lock lane jobs: %w", err)
	}
	out := make(map[uuid.UUID]bool, len(ids))
	for _, id := range ids {
		out[uuid.UUID(id.Bytes)] = true
	}
	return out, nil
}

// OverdueJob is a pending job past its expires_at with no live claim.
type OverdueJob struct {
	ClaimToken     int64
	UnknownPending bool
	ContactPointID uuid.UUID
	IntegrationIdx int16
	Payload        []byte
}

// OverdueJob reads job when it is pending, past its expires_at and not under a live claim.
func (t *OrgTx) OverdueJob(ctx context.Context, job uuid.UUID) (OverdueJob, bool, error) {
	r, err := t.q.OverdueJob(ctx, dbgen.OverdueJobParams{OrgID: pgUUID(t.org), ID: pgUUID(job)})
	if errors.Is(err, pgx.ErrNoRows) {
		return OverdueJob{}, false, nil
	}
	if err != nil {
		return OverdueJob{}, false, fmt.Errorf("store: overdue job: %w", err)
	}
	return OverdueJob{ClaimToken: r.ClaimToken, UnknownPending: r.UnknownPending, ContactPointID: uuid.UUID(r.ContactPointID.Bytes),
		IntegrationIdx: r.IntegrationIdx, Payload: []byte(r.Payload)}, true, nil
}

// TakeOverdueJob takes an overdue job as a claim does (claim_token + 1) and returns the new token.
func (t *OrgTx) TakeOverdueJob(ctx context.Context, job uuid.UUID) (int64, error) {
	tok, err := t.q.TakeOverdueJob(ctx, dbgen.TakeOverdueJobParams{OrgID: pgUUID(t.org), ID: pgUUID(job)})
	if err != nil {
		return 0, fmt.Errorf("store: take overdue job: %w", err)
	}
	return tok, nil
}

// PipelineLaneRow is a pipeline_lanes row. JobMembers is its JSON ("" NULL), JobOutcome "" NULL.
type PipelineLaneRow struct {
	FallbackUID, IntegrationUID string
	FallbackGen                 int64
	JobUnknown                  bool
	Retired                     bool
	Lineage                     *uuid.UUID
	Seq                         int64
	FirstKey                    []byte
	JobID                       *uuid.UUID
	JobMembers                  []byte
	JobOutcome                  string
	JobDoneAt, LastSentAt       *time.Time
}

func ptrUUID(u pgtype.UUID) *uuid.UUID {
	if !u.Valid {
		return nil
	}
	v := uuid.UUID(u.Bytes)
	return &v
}

// PipelineLanes reads and locks (FOR UPDATE) the organisation's lanes.
func (t *OrgTx) PipelineLanes(ctx context.Context) ([]PipelineLaneRow, error) {
	rows, err := t.q.PipelineLanes(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: pipeline lanes: %w", err)
	}
	out := make([]PipelineLaneRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, PipelineLaneRow{FallbackUID: r.FallbackUid, FallbackGen: r.FallbackGeneration, JobUnknown: r.JobUnknown,
			IntegrationUID: r.IntegrationUid, Retired: r.Retired, Lineage: ptrUUID(r.LineageID),
			Seq: r.Seq, FirstKey: r.FirstKey, JobID: ptrUUID(r.JobID), JobMembers: []byte(r.JobMembers), JobOutcome: r.JobOutcome,
			JobDoneAt: optTime(r.JobDoneAt), LastSentAt: optTime(r.LastSentAt)})
	}
	return out, nil
}

// UpsertLane writes a lane row.
func (t *OrgTx) UpsertLane(ctx context.Context, l PipelineLaneRow) error {
	var members []byte
	if len(l.JobMembers) > 0 {
		members = l.JobMembers
	}
	if err := t.q.UpsertLane(ctx, dbgen.UpsertLaneParams{OrgID: pgUUID(t.org), FallbackUid: l.FallbackUID, FallbackGeneration: l.FallbackGen,
		JobUnknown: l.JobUnknown, IntegrationUid: l.IntegrationUID,
		Retired: l.Retired, LineageID: optUUID(l.Lineage), Seq: l.Seq, FirstKey: l.FirstKey, JobID: optUUID(l.JobID), JobMembers: members,
		JobOutcome: optText(l.JobOutcome), JobDoneAt: optTS(l.JobDoneAt), LastSentAt: optTS(l.LastSentAt)}); err != nil {
		return fmt.Errorf("store: pipeline lane: %w", err)
	}
	return nil
}

// DeleteLane deletes a lane and what its receiver holds.
func (t *OrgTx) DeleteLane(ctx context.Context, fallbackUID string, fallbackGen int64, integrationUID string) error {
	if err := t.q.DeleteLaneSent(ctx, dbgen.DeleteLaneSentParams{OrgID: pgUUID(t.org), FallbackUid: fallbackUID, FallbackGeneration: fallbackGen,
		IntegrationUid: integrationUID}); err != nil {
		return fmt.Errorf("store: delete lane sent: %w", err)
	}
	if err := t.q.DeleteLane(ctx, dbgen.DeleteLaneParams{OrgID: pgUUID(t.org), FallbackUid: fallbackUID, FallbackGeneration: fallbackGen,
		IntegrationUid: integrationUID}); err != nil {
		return fmt.Errorf("store: delete lane: %w", err)
	}
	return nil
}

// PipelineSentRow is a pipeline_member_sent row.
type PipelineSentRow struct {
	FallbackUID, IntegrationUID string
	FallbackGen, Episode        int64
	Kind, Subject, State        string
	DeliveredAt                 time.Time
}

// PipelineSent reads what every lane's receiver holds.
func (t *OrgTx) PipelineSent(ctx context.Context) ([]PipelineSentRow, error) {
	rows, err := t.q.PipelineSent(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: pipeline sent: %w", err)
	}
	out := make([]PipelineSentRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, PipelineSentRow{FallbackUID: r.FallbackUid, FallbackGen: r.FallbackGeneration, IntegrationUID: r.IntegrationUid,
			Kind: r.Kind, Subject: r.Subject, Episode: r.Episode,
			State: r.SentState, DeliveredAt: pgTime(r.DeliveredAt).UTC()})
	}
	return out, nil
}

// UpsertSent writes what a lane's receiver holds of one alert.
func (t *OrgTx) UpsertSent(ctx context.Context, s PipelineSentRow) error {
	if err := t.q.UpsertSent(ctx, dbgen.UpsertSentParams{OrgID: pgUUID(t.org), FallbackUid: s.FallbackUID, FallbackGeneration: s.FallbackGen, Episode: s.Episode,
		IntegrationUid: s.IntegrationUID,
		Kind:           s.Kind, Subject: s.Subject, SentState: s.State, DeliveredAt: ts(s.DeliveredAt)}); err != nil {
		return fmt.Errorf("store: pipeline sent: %w", err)
	}
	return nil
}

// PruneResolvedSent forgets resolutions held of alerts that are gone.
func (t *OrgTx) PruneResolvedSent(ctx context.Context) error {
	if err := t.q.PruneResolvedSent(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: prune pipeline sent: %w", err)
	}
	return nil
}

// FallbackShare is the fallback contact point as re-read FOR SHARE at enqueue.
type FallbackShare struct {
	Found, IsFallback, Deleted bool
	Generation                 int64
	Integrations, Delivery     []byte
}

// FallbackForShare re-reads contact point id FOR SHARE.
func (t *OrgTx) FallbackForShare(ctx context.Context, id uuid.UUID) (FallbackShare, error) {
	r, err := t.q.FallbackForShare(ctx, dbgen.FallbackForShareParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if errors.Is(err, pgx.ErrNoRows) {
		return FallbackShare{}, nil
	}
	if err != nil {
		return FallbackShare{}, fmt.Errorf("store: fallback for share: %w", err)
	}
	return FallbackShare{Found: true, IsFallback: r.IsFallback, Generation: r.FallbackGeneration, Deleted: r.Deleted, Integrations: []byte(r.Integrations),
		Delivery: []byte(r.Delivery)}, nil
}

// StampFlushTerm is the dispatcher's first fenced write per organisation in a term: capable, with
// the term's token, stamped now.
func (t *OrgTx) StampFlushTerm(ctx context.Context, token int64) error {
	if err := t.q.StampFlushTerm(ctx, dbgen.StampFlushTermParams{Token: pgtype.Int8{Int64: token, Valid: true}, OrgID: pgUUID(t.org)}); err != nil {
		return fmt.Errorf("store: flush term stamp: %w", err)
	}
	return nil
}

// StampFlushProgress stamps a completed flush pass with the term's token.
func (t *OrgTx) StampFlushProgress(ctx context.Context, token int64) error {
	if err := t.q.StampFlushProgress(ctx, dbgen.StampFlushProgressParams{Token: pgtype.Int8{Int64: token, Valid: true}, OrgID: pgUUID(t.org)}); err != nil {
		return fmt.Errorf("store: flush progress stamp: %w", err)
	}
	return nil
}

// pipelineStatus reads the status route's pipeline member in the status snapshot (T16-039). The
// fallback shown, what its lanes hold and the block reason all come from this snapshot's live
// fallback contact point, never from the watchdog's last visit (#577 review r1 #7).
func (t *OrgTx) pipelineStatus(ctx context.Context) (core.PipelineStatus, error) {
	var st core.PipelineStatus
	o := pgUUID(t.org)
	l, err := t.PipelineLeader(ctx)
	if err != nil {
		return st, err
	}
	st.LeaderGap = l.Gap
	checked, err := t.q.StatusPipelineState(ctx, o)
	if err != nil {
		return st, fmt.Errorf("store: status pipeline: %w", err)
	}
	if len(checked) == 1 {
		if at := optTime(checked[0]); at != nil {
			st.LastPassAt = *at
		}
	}
	fbs, err := t.q.StatusPipelineFallback(ctx, o)
	if err != nil {
		return st, fmt.Errorf("store: status fallback: %w", err)
	}
	sent := map[[2]string]map[string]string{}
	switch {
	case len(fbs) == 0:
		st.Blocked = "no_fallback"
	default:
		var integs []struct {
			Disabled bool `json:"disabled"`
		}
		_ = json.Unmarshal([]byte(fbs[0].Integrations), &integs)
		usable := false
		for _, i := range integs {
			usable = usable || !i.Disabled
		}
		st.Fallback = &core.PipelineFallback{UID: fbs[0].Uid, Usable: usable}
		if !usable {
			st.Blocked = "no_destination"
		}
		ss, err := t.q.StatusPipelineSent(ctx, dbgen.StatusPipelineSentParams{OrgID: o, FallbackUid: fbs[0].Uid,
			FallbackGeneration: fbs[0].FallbackGeneration})
		if err != nil {
			return st, fmt.Errorf("store: status pipeline sent: %w", err)
		}
		for _, s := range ss {
			k := [2]string{s.Kind + "\x00" + s.Subject, strconv.FormatInt(s.Episode, 10)}
			if sent[k] == nil {
				sent[k] = map[string]string{}
			}
			sent[k][s.IntegrationUid] = s.SentState
		}
	}
	rows, err := t.q.StatusPipelineAlerts(ctx, dbgen.StatusPipelineAlertsParams{OrgID: o, MaxRows: core.MaxPipelineAlerts + 1})
	if err != nil {
		return st, fmt.Errorf("store: status pipeline alerts: %w", err)
	}
	if len(rows) > core.MaxPipelineAlerts {
		rows, st.Truncated = rows[:core.MaxPipelineAlerts], true
	}
	st.Alerts = make([]core.PipelineAlert, 0, len(rows))
	for _, r := range rows {
		d, err := decodeDetail(r.Detail)
		if err != nil {
			return st, err
		}
		a := core.PipelineAlert{Kind: core.PipelineKind(r.Kind), Subject: r.Subject, State: r.State, Since: pgTime(r.Since).UTC(),
			Delivered: sent[[2]string{r.Kind + "\x00" + r.Subject, strconv.FormatInt(r.Episode, 10)}], Detail: d}
		if a.Delivered == nil {
			a.Delivered = map[string]string{}
		}
		if at := optTime(r.ResolvedAt); at != nil {
			a.ResolvedAt = *at
		}
		st.Alerts = append(st.Alerts, a)
	}
	return st, nil
}
