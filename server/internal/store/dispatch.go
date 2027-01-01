package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The dispatcher's statements (#601, T11 §4.6, T16 §4.8, ADR-0076). Each runs in the caller's
// organisation-bound transaction (the leader's fenced one for writes) and names org_id.

// DispatchProbe is the gauges' read of one organisation.
type DispatchProbe struct {
	Pending int64
	Oldest  *time.Time // the oldest pending event's visibility; nil when none is pending
	Groups  int64
}

// DispatchEvent is one pending outbox event. HasRule is false for heartbeat and meta events.
type DispatchEvent struct {
	ID         int64
	Rule       uuid.UUID
	HasRule    bool
	LabelsHash [8]byte
	Kind       string
	Body       []byte
	Visible    time.Time // coalesce(visible_at, created_at)
}

// EpisodeRow is a notify_alerts row (an episode's copy in one group). Key is rule id ‖
// labels_hash. RouteIDs are the routes placing a routed copy (nil on a legacy copy); Ref is the
// group's receiver reference, read with the copies of a fingerprint (#575).
type EpisodeRow struct {
	GroupHash [32]byte
	Key       [24]byte
	Start     time.Time
	State     string
	Rule      uuid.UUID
	Labels    []byte
	End       *time.Time
	EventID   int64
	Origin    time.Time
	RouteIDs  []string
	Ref       string
	// InhibitedBy is the inhibition rule the copy was inhibited by at its group's last decision
	// ("" none, #635).
	InhibitedBy string
	// MutedBy is what muted the copy ("silence:<id>", ADR-0098), or "moved" or "asked" when the alert was held back before it came to this group, until
	// a message tells its alert again; UnmutedAt when one did last.
	MutedBy   string
	UnmutedAt *time.Time
	// Unseen says of an ended copy that nobody saw its alert fine: "open" while its page outside waits for that, "back" once the alert fires again, "fine" once it was (T16-003).
	Unseen string
}

// NotifyGroupRow is a notify_groups row. Cutoff, Receiver and the revisions are nil until set.
// Rule is uuid.Nil on a routed group (#575), which has a receiver reference (ReceiverRef nil on a
// legacy group reads @default) and its group labels; Decided is false until its first decision.
type NotifyGroupRow struct {
	Hash             [32]byte
	RouteID          string
	GroupKey         string
	Rule             uuid.UUID
	NextFlushAt      time.Time
	Cutoff           *int64
	Receiver         *uuid.UUID
	NotifyRevision   *int64
	RouteRevision    *int64
	CreatedAt        time.Time
	Fencing          int64
	ReceiverRef      *string
	GroupLabels      []byte
	ReceiverRevision *int64
	CutoffHolds      []uuid.UUID
	// CutoffDeadline is the deadline a routed group's cutoff was taken for: until the cutoff is
	// cleared, that deadline is the one decided (#575 review r3).
	CutoffDeadline *time.Time
	Decided        bool
	// EffectiveRef is an owner-of-origin group's recorded contact point uid (#703): the receiver
	// its last deadline used. RoutingEntityKey is the entity fixed at its first page ("" none);
	// nil until then.
	EffectiveRef     *string
	RoutingEntityKey *string
	// LookAt is when to ask whether a mute has gone (nil: nothing here waits for that); MutedBy the silences that mute here;
	// RegularAt the regular deadline while the decision of a look is under way (ADR-0098).
	LookAt    *time.Time
	MutedBy   []uuid.UUID
	RegularAt *time.Time
}

// GroupRule is a group's rule with its head spec's fields. Found is false when the rule is gone.
type GroupRule struct {
	Found          bool
	UID, Title     string
	DeletedAt      *time.Time
	NotifyRevision int64
	Severity       string
	Annotations    []byte
	Notify         bool
	Paused         bool // alert_rules.paused (#616): the dispatcher holds the group's decisions
}

// RouteSnapshot is the route revision, the live default contact point and the group's rule, read
// in one statement. Found is false when the organisation has no default; Rule.Found when the rule
// is gone.
type RouteSnapshot struct {
	Revision     int64
	Found        bool
	Receiver     uuid.UUID
	Name         string
	Delivery     []byte
	Integrations []byte
	Rule         GroupRule
}

// Lineage is an open nflog lineage.
type Lineage struct {
	ID      uuid.UUID
	LastSeq int64
	// MsgDomain is the lineage's msgid_domain (#574), "" when an older writer opened it.
	MsgDomain string
}

// LastNflog is a lineage's latest row.
type LastNflog struct {
	Seq    int64
	Firing []byte
	SentAt time.Time
	Reason string
	// Carried are the members kept as sent while inhibited (#635).
	Carried []byte
}

// NflogRow is an nflog row to insert.
type NflogRow struct {
	Lineage      uuid.UUID
	Seq          int64
	IdemKey      [32]byte
	RouteID      string
	GroupKey     string
	Firing       []byte
	Resolved     []byte
	FiringHash   [32]byte
	ResolvedHash [32]byte
	Reason       string
	Jobs         int64
	WindowStart  time.Time
	SentAt       time.Time
	Fence        int64
	// Carried are the members kept as sent while inhibited (#635; nil: none).
	Carried []byte
}

// PruneDispatchCounts are the rows one retention run deleted.
type PruneDispatchCounts struct {
	Events, Nflog, Lineages, Episodes int64
	PauseSpans                        int64 // settled rule pause spans no deadline can reach (#616)
	RateBuckets, Digests              int64 // rate logs unwritten for 24 h; digests no longer pending (#633)
	RouteFallbacks                    int64 // incident route fallback records older than 7 days (#694)
	Sources, RuleRoutes               int64 // inhibition source versions before the floor; stale rule routes (#635)
	SilenceMarks, Silences            int64 // marks of silenced alerts, and silences, older than the alert history (ADR-0098)
}

func optInt8(p *int64) pgtype.Int8 {
	if p == nil {
		return pgtype.Int8{}
	}
	return pgtype.Int8{Int64: *p, Valid: true}
}

func optTextPtr(p *string) pgtype.Text {
	if p == nil {
		return pgtype.Text{}
	}
	return pgtype.Text{String: *p, Valid: true}
}

func optUUID(p *uuid.UUID) pgtype.UUID {
	if p == nil {
		return pgtype.UUID{}
	}
	return pgUUID(*p)
}

func int8Ptr(v pgtype.Int8) *int64 {
	if !v.Valid {
		return nil
	}
	x := v.Int64
	return &x
}

func stampPtr(v pgtype.Timestamptz) *time.Time {
	if !v.Valid {
		return nil
	}
	x := v.Time
	return &x
}

// DispatchProbe reads the organisation's pending events and groups.
func (t *OrgTx) DispatchProbe(ctx context.Context) (DispatchProbe, error) {
	r, err := t.q.DispatchProbe(ctx, pgUUID(t.org))
	if err != nil {
		return DispatchProbe{}, fmt.Errorf("store: dispatch probe: %w", err)
	}
	return DispatchProbe{Pending: r.Pending, Oldest: stampPtr(r.Oldest), Groups: r.Groups}, nil
}

// PendingEvents locks and returns the oldest n unconsumed events with id at most through, in id
// order.
func (t *OrgTx) PendingEvents(ctx context.Context, n int, through int64) ([]DispatchEvent, error) {
	rows, err := t.q.PendingEvents(ctx, dbgen.PendingEventsParams{OrgID: pgUUID(t.org), Through: through, N: int32(min(max(n, 0), 1<<20))}) // #nosec G115 -- bounded
	if err != nil {
		return nil, fmt.Errorf("store: pending events: %w", err)
	}
	out := make([]DispatchEvent, 0, len(rows))
	for _, r := range rows {
		e := DispatchEvent{ID: r.ID, Rule: uuid.UUID(r.RuleID.Bytes), HasRule: r.RuleID.Valid, Kind: r.Kind, Body: []byte(r.Body), Visible: r.Visible.Time}
		copy(e.LabelsHash[:], r.LabelsHash)
		out = append(out, e)
	}
	return out, nil
}

// RuleMaxPending returns the newest unconsumed event id of the rule, or nil when none is pending.
func (t *OrgTx) RuleMaxPending(ctx context.Context, rule uuid.UUID) (*int64, error) {
	id, err := t.q.RuleMaxPending(ctx, dbgen.RuleMaxPendingParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule)})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("store: rule max pending: %w", err)
	}
	return &id, nil
}

// RulePendingThrough reports whether an event of the rule with id ≤ cutoff is unconsumed.
func (t *OrgTx) RulePendingThrough(ctx context.Context, rule uuid.UUID, cutoff int64) (bool, error) {
	ok, err := t.q.RulePendingThrough(ctx, dbgen.RulePendingThroughParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), Cutoff: cutoff})
	if err != nil {
		return false, fmt.Errorf("store: rule pending through: %w", err)
	}
	return ok, nil
}

// ConsumeEvents marks the events consumed at at.
func (t *OrgTx) ConsumeEvents(ctx context.Context, ids []int64, at time.Time) error {
	if len(ids) == 0 {
		return nil
	}
	if err := t.q.ConsumeEvents(ctx, dbgen.ConsumeEventsParams{At: stamp(at), OrgID: pgUUID(t.org), Ids: ids}); err != nil {
		return fmt.Errorf("store: consume events: %w", err)
	}
	return nil
}

// DispatchState returns the organisation's enablement time and routed policy version, or false
// when it has no row.
func (t *OrgTx) DispatchState(ctx context.Context) (time.Time, int64, bool, error) {
	v, err := t.q.DispatchState(ctx, pgUUID(t.org))
	if errors.Is(err, pgx.ErrNoRows) {
		return time.Time{}, 0, false, nil
	}
	if err != nil {
		return time.Time{}, 0, false, fmt.Errorf("store: dispatch state: %w", err)
	}
	return v.EnabledAt.Time, v.PolicyVersion, true, nil
}

// CreateDispatchState records the organisation's first enablement.
func (t *OrgTx) CreateDispatchState(ctx context.Context, enabledAt time.Time) error {
	if err := t.q.CreateDispatchState(ctx, dbgen.CreateDispatchStateParams{OrgID: pgUUID(t.org), EnabledAt: stamp(enabledAt)}); err != nil {
		return fmt.Errorf("store: create dispatch state: %w", err)
	}
	return nil
}

// routeIDs reads a copy's route ids joined by "," ("" for a legacy copy).
func routeIDs(s string) []string {
	if s == "" {
		return nil
	}
	return strings.Split(s, ",")
}

func episodeOf(gh, key []byte, start pgtype.Timestamptz, state string, rule pgtype.UUID, labels string, end pgtype.Timestamptz,
	ev int64, origin pgtype.Timestamptz) EpisodeRow {
	e := EpisodeRow{Start: start.Time, State: state, Rule: uuid.UUID(rule.Bytes), Labels: []byte(labels), End: stampPtr(end), EventID: ev,
		Origin: origin.Time}
	copy(e.GroupHash[:], gh)
	copy(e.Key[:], key)
	return e
}

// EpisodeKey names one fingerprint in one group.
type EpisodeKey struct {
	GroupHash [32]byte
	Key       [24]byte
}

// Episodes locks and returns every episode of the given fingerprints, by key and start.
func (t *OrgTx) Episodes(ctx context.Context, keys []EpisodeKey) ([]EpisodeRow, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	p := dbgen.EpisodesByKeysParams{OrgID: pgUUID(t.org)}
	for _, k := range keys {
		p.GroupHashes = append(p.GroupHashes, k.GroupHash[:])
		p.AlertKeys = append(p.AlertKeys, k.Key[:])
	}
	rows, err := t.q.EpisodesByKeys(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: episodes: %w", err)
	}
	out := make([]EpisodeRow, 0, len(rows))
	for _, r := range rows {
		e := episodeOf(r.GroupHash, r.AlertKey, r.StartsAt, r.State, r.RuleID, r.Labels, r.EndsAt, r.EventID, r.Origin)
		e.MutedBy, e.Unseen = r.MutedBy, r.Unseen
		out = append(out, e)
	}
	return out, nil
}

// GroupEpisodes locks and returns every episode of the group, by key and start.
func (t *OrgTx) GroupEpisodes(ctx context.Context, group [32]byte) ([]EpisodeRow, error) {
	rows, err := t.q.GroupEpisodes(ctx, dbgen.GroupEpisodesParams{OrgID: pgUUID(t.org), GroupHash: group[:]})
	if err != nil {
		return nil, fmt.Errorf("store: group episodes: %w", err)
	}
	out := make([]EpisodeRow, 0, len(rows))
	for _, r := range rows {
		e := episodeOf(r.GroupHash, r.AlertKey, r.StartsAt, r.State, r.RuleID, r.Labels, r.EndsAt, r.EventID, r.Origin)
		e.RouteIDs, e.InhibitedBy, e.MutedBy, e.UnmutedAt, e.Unseen = routeIDs(r.RouteIds), r.InhibitedBy, r.MutedBy, stampPtr(r.UnmutedAt), r.Unseen
		out = append(out, e)
	}
	return out, nil
}

// UpsertEpisodes writes new episodes and the state, labels, end, event and route ids of existing
// ones. Only a new one takes MutedBy.
func (t *OrgTx) UpsertEpisodes(ctx context.Context, eps []EpisodeRow) error {
	if len(eps) == 0 {
		return nil
	}
	p := dbgen.UpsertEpisodesParams{OrgID: pgUUID(t.org)}
	for i := range eps {
		e := &eps[i]
		p.GroupHashes = append(p.GroupHashes, e.GroupHash[:])
		p.AlertKeys = append(p.AlertKeys, e.Key[:])
		p.Starts = append(p.Starts, stamp(e.Start))
		p.States = append(p.States, e.State)
		p.RuleIds = append(p.RuleIds, pgUUID(e.Rule))
		p.Labels = append(p.Labels, jsonOr(e.Labels))
		p.Ends = append(p.Ends, nullStamp(e.End))
		p.EventIds = append(p.EventIds, e.EventID)
		p.Origins = append(p.Origins, stamp(e.Origin))
		p.RouteIds = append(p.RouteIds, strings.Join(e.RouteIDs, ","))
		p.MutedBys = append(p.MutedBys, e.MutedBy)
		p.Unseens = append(p.Unseens, e.Unseen)
	}
	if err := t.q.UpsertEpisodes(ctx, p); err != nil {
		return fmt.Errorf("store: upsert episodes: %w", err)
	}
	return nil
}

// DeleteEpisodes deletes the group's episodes named by (key, start).
func (t *OrgTx) DeleteEpisodes(ctx context.Context, group [32]byte, eps []EpisodeRow) error {
	if len(eps) == 0 {
		return nil
	}
	p := dbgen.DeleteEpisodesParams{OrgID: pgUUID(t.org), GroupHash: group[:]}
	for i := range eps {
		p.AlertKeys = append(p.AlertKeys, eps[i].Key[:])
		p.Starts = append(p.Starts, stamp(eps[i].Start))
	}
	if err := t.q.DeleteEpisodes(ctx, p); err != nil {
		return fmt.Errorf("store: delete episodes: %w", err)
	}
	return nil
}

// EnsureNotifyGroup inserts the group unless it exists (an existing group keeps its deadline).
func (t *OrgTx) EnsureNotifyGroup(ctx context.Context, g NotifyGroupRow) error {
	rule := pgUUID(g.Rule)
	if g.Rule == uuid.Nil {
		rule = pgtype.UUID{}
	}
	labels := pgtype.Text{}
	if g.GroupLabels != nil {
		labels = pgtype.Text{String: string(g.GroupLabels), Valid: true}
	}
	err := t.q.EnsureNotifyGroup(ctx, dbgen.EnsureNotifyGroupParams{OrgID: pgUUID(t.org), GroupHash: g.Hash[:], RouteID: g.RouteID,
		GroupKey: g.GroupKey, RuleID: rule, NextFlushAt: stamp(g.NextFlushAt), Receiver: optUUID(g.Receiver),
		NotifyRevision: optInt8(g.NotifyRevision), RouteRevision: optInt8(g.RouteRevision), CreatedAt: stamp(g.CreatedAt), Fencing: g.Fencing,
		ReceiverRef: optTextPtr(g.ReceiverRef), GroupLabels: labels, Decided: g.Decided || g.ReceiverRef == nil})
	if err != nil {
		return fmt.Errorf("store: ensure notify group: %w", err)
	}
	return nil
}

// DueNotifyGroups returns at most n groups due at now and before before, earliest first, except
// those in skip.
func (t *OrgTx) DueNotifyGroups(ctx context.Context, now, before time.Time, n int, skip [][32]byte) ([][32]byte, error) {
	sk := make([][]byte, 0, len(skip))
	for i := range skip {
		sk = append(sk, skip[i][:])
	}
	rows, err := t.q.DueNotifyGroups(ctx, dbgen.DueNotifyGroupsParams{OrgID: pgUUID(t.org), Now: stamp(now), Before: stamp(before), Skip: sk,
		N: int32(min(max(n, 0), 1<<20))}) // #nosec G115 -- bounded
	if err != nil {
		return nil, fmt.Errorf("store: due notify groups: %w", err)
	}
	out := make([][32]byte, len(rows))
	for i, r := range rows {
		copy(out[i][:], r)
	}
	return out, nil
}

// LockNotifyGroup locks and returns the group, or false when it does not exist.
func (t *OrgTx) LockNotifyGroup(ctx context.Context, group [32]byte) (NotifyGroupRow, bool, error) {
	r, err := t.q.LockNotifyGroup(ctx, dbgen.LockNotifyGroupParams{OrgID: pgUUID(t.org), GroupHash: group[:]})
	if errors.Is(err, pgx.ErrNoRows) {
		return NotifyGroupRow{}, false, nil
	}
	if err != nil {
		return NotifyGroupRow{}, false, fmt.Errorf("store: lock notify group: %w", err)
	}
	g := NotifyGroupRow{RouteID: r.RouteID, GroupKey: r.GroupKey, Rule: uuid.UUID(r.RuleID.Bytes), NextFlushAt: r.NextFlushAt.Time,
		Cutoff: int8Ptr(r.CutoffEventID), NotifyRevision: int8Ptr(r.NotifyRevision), RouteRevision: int8Ptr(r.RouteRevision),
		CreatedAt: r.CreatedAt.Time, ReceiverRevision: int8Ptr(r.ReceiverRevision), CutoffDeadline: stampPtr(r.CutoffDeadline), Decided: r.Decided,
		LookAt: stampPtr(r.LookAt), RegularAt: stampPtr(r.RegularAt)}
	for _, m := range r.MutedBy {
		g.MutedBy = append(g.MutedBy, uuid.UUID(m.Bytes))
	}
	if r.ReceiverRef.Valid {
		ref := r.ReceiverRef.String
		g.ReceiverRef = &ref
	}
	if r.GroupLabels != "" {
		g.GroupLabels = []byte(r.GroupLabels)
	}
	for _, h := range r.CutoffHolds {
		g.CutoffHolds = append(g.CutoffHolds, uuid.UUID(h.Bytes))
	}
	copy(g.Hash[:], r.GroupHash)
	if r.Receiver.Valid {
		id := uuid.UUID(r.Receiver.Bytes)
		g.Receiver = &id
	}
	if r.EffectiveRef.Valid {
		v := r.EffectiveRef.String
		g.EffectiveRef = &v
	}
	if r.RoutingEntityKey.Valid {
		v := r.RoutingEntityKey.String
		g.RoutingEntityKey = &v
	}
	return g, true, nil
}

// UpdateNotifyGroup writes the group's deadline, cutoff (with its held rules), receiver,
// revisions, decided flag, fencing, an owner group's effective reference and frozen entity, and when to look at its mutes.
func (t *OrgTx) UpdateNotifyGroup(ctx context.Context, g NotifyGroupRow) error {
	var holds []pgtype.UUID
	deadline := nullStamp(g.CutoffDeadline)
	if g.Cutoff == nil { // the deadline goes with its cutoff
		deadline = pgtype.Timestamptz{}
	}
	if g.CutoffHolds != nil {
		holds = make([]pgtype.UUID, 0, len(g.CutoffHolds))
		for _, h := range g.CutoffHolds {
			holds = append(holds, pgUUID(h))
		}
	}
	err := t.q.UpdateNotifyGroup(ctx, dbgen.UpdateNotifyGroupParams{NextFlushAt: stamp(g.NextFlushAt), CutoffEventID: optInt8(g.Cutoff),
		Receiver: optUUID(g.Receiver), NotifyRevision: optInt8(g.NotifyRevision), RouteRevision: optInt8(g.RouteRevision),
		Fencing: g.Fencing, ReceiverRevision: optInt8(g.ReceiverRevision), CutoffHolds: holds, CutoffDeadline: deadline, Decided: g.Decided || g.ReceiverRef == nil,
		EffectiveRef: optTextPtr(g.EffectiveRef), RoutingEntityKey: optTextPtr(g.RoutingEntityKey),
		LookAt: nullStamp(g.LookAt), MutedBy: uuidsOrNull(g.MutedBy), RegularAt: nullStamp(g.RegularAt), OrgID: pgUUID(t.org), GroupHash: g.Hash[:]})
	if err != nil {
		return fmt.Errorf("store: update notify group: %w", err)
	}
	return nil
}

// DeleteNotifyGroup deletes the group.
func (t *OrgTx) DeleteNotifyGroup(ctx context.Context, group [32]byte) error {
	if err := t.q.DeleteNotifyGroup(ctx, dbgen.DeleteNotifyGroupParams{OrgID: pgUUID(t.org), GroupHash: group[:]}); err != nil {
		return fmt.Errorf("store: delete notify group: %w", err)
	}
	return nil
}

// PauseSpan is one pause of a rule (#616): from PausedAt; ResumedAt and SettledAt nil while open
// or unsettled. DeletedAt is the rule's deletion, which ends the span.
type PauseSpan struct {
	PausedAt                        time.Time
	ResumedAt, SettledAt, DeletedAt *time.Time
}

// PauseHold is the rule's spans that can still hold a deadline.
type PauseHold []PauseSpan

// Holds reports whether the deadline w decides nothing (#616). A deadline at or after the rule's
// deletion is never held (closeDeleted decides it). Otherwise it is held while a span is open (the
// rule is paused now: every deadline, also an overdue one from before the pause, so a receiver
// change made during the pause is not acted on), and when a span covers it: paused_at <= w and
// the span unsettled or w before settled_at.
func (h PauseHold) Holds(w time.Time) bool {
	for _, s := range h {
		if s.DeletedAt != nil && !w.Before(*s.DeletedAt) {
			continue
		}
		if s.ResumedAt == nil && s.DeletedAt == nil {
			return true
		}
		if !w.Before(s.PausedAt) && (s.SettledAt == nil || w.Before(*s.SettledAt)) {
			return true
		}
	}
	return false
}

// RulePauseHold reads the rule's pause spans that are open, unsettled or settled after w, with
// the rule's deletion, in one statement (#616).
func (t *OrgTx) RulePauseHold(ctx context.Context, rule uuid.UUID, w time.Time) (PauseHold, error) {
	rows, err := t.q.RulePauseSpans(ctx, dbgen.RulePauseSpansParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), W: ts(w)})
	if err != nil {
		return nil, fmt.Errorf("store: rule pause spans: %w", err)
	}
	out := make(PauseHold, 0, len(rows))
	for _, r := range rows {
		out = append(out, PauseSpan{PausedAt: r.PausedAt.Time.UTC(), ResumedAt: stampPtr(r.ResumedAt), SettledAt: stampPtr(r.SettledAt),
			DeletedAt: stampPtr(r.DeletedAt)})
	}
	return out, nil
}

// PrunePauseSpans deletes the settled pause spans older than keep that no group deadline of their
// rule can reach any more (#616).
func (t *OrgTx) PrunePauseSpans(ctx context.Context, keep time.Duration) (int64, error) {
	n, err := t.q.PrunePauseSpans(ctx, dbgen.PrunePauseSpansParams{OrgID: pgUUID(t.org), KeepS: int64(keep / time.Second)})
	if err != nil {
		return 0, fmt.Errorf("store: prune pause spans: %w", err)
	}
	return n, nil
}

// RouteSnapshot reads the route revision, the default contact point and the group's rule with its
// head spec's fields in one statement (one snapshot, #601 r1 #1).
func (t *OrgTx) RouteSnapshot(ctx context.Context, rule uuid.UUID) (RouteSnapshot, error) {
	r, err := t.q.RouteSnapshot(ctx, dbgen.RouteSnapshotParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule)})
	if err != nil {
		return RouteSnapshot{}, fmt.Errorf("store: route snapshot: %w", err)
	}
	out := RouteSnapshot{Revision: r.Revision, Found: r.Found, Receiver: uuid.UUID(r.Receiver.Bytes), Name: r.Name,
		Delivery: []byte(r.Delivery), Integrations: []byte(r.Integrations)}
	if r.RuleFound {
		out.Rule = GroupRule{Found: true, UID: r.RuleUid, Title: r.RuleTitle, DeletedAt: stampPtr(r.RuleDeletedAt),
			NotifyRevision: r.NotifyRevision, Severity: r.Severity, Annotations: []byte(r.Annotations), Notify: r.Notify,
			Paused: r.Paused}
	}
	return out, nil
}

// OpenLineage locks and returns the receiver's open lineage of the group, or false.
func (t *OrgTx) OpenLineage(ctx context.Context, receiver uuid.UUID, group [32]byte) (Lineage, bool, error) {
	r, err := t.q.OpenLineage(ctx, dbgen.OpenLineageParams{OrgID: pgUUID(t.org), Receiver: pgUUID(receiver), GroupHash: group[:]})
	if errors.Is(err, pgx.ErrNoRows) {
		return Lineage{}, false, nil
	}
	if err != nil {
		return Lineage{}, false, fmt.Errorf("store: open lineage: %w", err)
	}
	return Lineage{ID: uuid.UUID(r.ID.Bytes), LastSeq: r.LastSeq, MsgDomain: r.MsgidDomain.String}, true, nil
}

// CreateLineage opens a lineage with id for the receiver and group, and its Message-ID domain
// (#574; "" stores NULL).
func (t *OrgTx) CreateLineage(ctx context.Context, id, receiver uuid.UUID, group [32]byte, msgDomain string) error {
	err := t.q.CreateLineage(ctx, dbgen.CreateLineageParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Receiver: pgUUID(receiver), GroupHash: group[:],
		MsgidDomain: optText(msgDomain)})
	if err != nil {
		return fmt.Errorf("store: create lineage: %w", err)
	}
	return nil
}

// BumpLineage advances the open lineage's sequence and returns the new number.
func (t *OrgTx) BumpLineage(ctx context.Context, id uuid.UUID) (int64, error) {
	seq, err := t.q.BumpLineage(ctx, dbgen.BumpLineageParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if err != nil {
		return 0, fmt.Errorf("store: bump lineage: %w", err)
	}
	return seq, nil
}

// CloseLineage closes the lineage at at.
func (t *OrgTx) CloseLineage(ctx context.Context, id uuid.UUID, at time.Time) error {
	if err := t.q.CloseLineage(ctx, dbgen.CloseLineageParams{ClosedAt: stamp(at), OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: close lineage: %w", err)
	}
	return nil
}

// LastNflog returns the lineage's latest row, or false when it has none.
func (t *OrgTx) LastNflog(ctx context.Context, lineage uuid.UUID) (LastNflog, bool, error) {
	r, err := t.q.LastNflog(ctx, dbgen.LastNflogParams{OrgID: pgUUID(t.org), LineageID: pgUUID(lineage)})
	if errors.Is(err, pgx.ErrNoRows) {
		return LastNflog{}, false, nil
	}
	if err != nil {
		return LastNflog{}, false, fmt.Errorf("store: last nflog: %w", err)
	}
	return LastNflog{Seq: r.Seq, Firing: []byte(r.Firing), SentAt: r.SentAt.Time, Reason: r.Reason, Carried: []byte(r.Carried)}, true, nil
}

// ErrNflogConflict is an nflog row whose (lineage, seq) or key already exists: a replay.
var ErrNflogConflict = errors.New("store: nflog row exists")

// InsertNflog inserts the row; a replay inserts nothing and returns ErrNflogConflict.
func (t *OrgTx) InsertNflog(ctx context.Context, r NflogRow) error {
	_, err := t.q.InsertNflog(ctx, dbgen.InsertNflogParams{OrgID: pgUUID(t.org), LineageID: pgUUID(r.Lineage), Seq: r.Seq, IdemKey: r.IdemKey[:],
		RouteID: r.RouteID, GroupKey: r.GroupKey, Firing: r.Firing, Resolved: r.Resolved, FiringSetHash: r.FiringHash[:],
		ResolvedSetHash: r.ResolvedHash[:], Reason: r.Reason, Jobs: r.Jobs, WindowStart: stamp(r.WindowStart), SentAt: stamp(r.SentAt),
		Fence: r.Fence, Carried: carriedJSON(r.Carried)})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNflogConflict
	}
	if err != nil {
		return fmt.Errorf("store: insert nflog: %w", err)
	}
	return nil
}

// PruneDispatch is one organisation's retention run (#601 §4.7). keepBefore bounds the consumed
// events and the orphan episodes are deleted, at most n rows each; the nflog rows of open
// lineages but the latest, and the dead lineages with their rows, share one allowance of n nflog
// rows (the latest row of a dead lineage stays until the lineage goes). Nflog counts every nflog
// row deleted.
func (t *OrgTx) PruneDispatch(ctx context.Context, keepBefore, cut time.Time, n int) (PruneDispatchCounts, error) {
	lim := func(v int) int32 { return int32(min(max(v, 0), 1<<20)) } // #nosec G115 -- bounded
	var c PruneDispatchCounts
	var err error
	if c.Events, err = t.q.PruneConsumedEvents(ctx, dbgen.PruneConsumedEventsParams{OrgID: pgUUID(t.org), Before: stamp(keepBefore), N: lim(n)}); err != nil {
		return c, fmt.Errorf("store: prune events: %w", err)
	}
	left := n
	if left > 0 {
		k, err := t.q.PruneNflogRows(ctx, dbgen.PruneNflogRowsParams{OrgID: pgUUID(t.org), Cut: stamp(cut), N: lim(left)})
		if err != nil {
			return c, fmt.Errorf("store: prune nflog: %w", err)
		}
		c.Nflog += k
		left -= int(k)
	}
	if left > 0 {
		k, err := t.q.PruneDeadNflogRows(ctx, dbgen.PruneDeadNflogRowsParams{OrgID: pgUUID(t.org), Cut: stamp(cut), N: lim(left)})
		if err != nil {
			return c, fmt.Errorf("store: prune nflog: %w", err)
		}
		c.Nflog += k
		left -= int(k)
	}
	if left > 0 {
		r, err := t.q.PruneDeadLineages(ctx, dbgen.PruneDeadLineagesParams{OrgID: pgUUID(t.org), Cut: stamp(cut), N: lim(left)})
		if err != nil {
			return c, fmt.Errorf("store: prune lineages: %w", err)
		}
		c.Nflog += r.Rows
		c.Lineages = r.Lineages
	}
	if c.Episodes, err = t.q.PruneOrphanEpisodes(ctx, dbgen.PruneOrphanEpisodesParams{OrgID: pgUUID(t.org), N: lim(n)}); err != nil {
		return c, fmt.Errorf("store: prune episodes: %w", err)
	}
	return c, nil
}

// StampEventsVisible stamps the tick transaction's new events visible at clock_timestamp(): the
// evaluator's last statement before COMMIT (ADR-0076).
func (t *OrgTx) StampEventsVisible(ctx context.Context, ids []int64) error {
	if len(ids) == 0 {
		return nil
	}
	if err := t.q.StampEventsVisible(ctx, dbgen.StampEventsVisibleParams{OrgID: pgUUID(t.org), Ids: ids}); err != nil {
		return fmt.Errorf("store: stamp events visible: %w", err)
	}
	return nil
}

// GrouperGate is the incident grouper's progress the dispatcher's ingest gate reads (#694 §4.1):
// its cursor, its lowest held event (0: none), whether it is failed and its gap. Found is false
// when the grouper never visited the organisation.
type GrouperGate struct {
	Found      bool
	AfterID    int64
	MinPending int64
	Failed     bool
	GapUntil   *time.Time
}

// GrouperGate reads the grouper's progress.
func (t *OrgTx) GrouperGate(ctx context.Context) (GrouperGate, error) {
	rows, err := t.q.GrouperGate(ctx, pgUUID(t.org))
	if err != nil {
		return GrouperGate{}, fmt.Errorf("store: grouper gate: %w", err)
	}
	if len(rows) == 0 {
		return GrouperGate{}, nil
	}
	r := rows[0]
	return GrouperGate{Found: true, AfterID: r.AfterID, MinPending: r.MinPending, Failed: r.Failed, GapUntil: stampPtr(r.GapUntil)}, nil
}

// FirstVisibleAbove is the id and visibility of the first unconsumed transition event above id g;
// ok is false when none is pending.
func (t *OrgTx) FirstVisibleAbove(ctx context.Context, g int64) (int64, time.Time, bool, error) {
	rows, err := t.q.FirstVisibleAbove(ctx, dbgen.FirstVisibleAboveParams{OrgID: pgUUID(t.org), G: g})
	if err != nil {
		return 0, time.Time{}, false, fmt.Errorf("store: first visible above: %w", err)
	}
	if len(rows) == 0 {
		return 0, time.Time{}, false, nil
	}
	return rows[0].ID, rows[0].Visible.Time, true, nil
}

// EpisodeStart names an episode by its alert and start.
type EpisodeStart struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	Start      time.Time
}

// IncidentAt is an episode's newest stamped state transition at or before its start (Stamped
// false: none) and the one incident whose membership of the alert covers its start (nil: none, or
// more than one).
type IncidentAt struct {
	Stamped  bool
	StampAt  time.Time
	Incident uuid.UUID
	ToState  string
	Member   *uuid.UUID
}

// IncidentsAt reads the stamps and the instances' incidents of the episodes, in their order.
func (t *OrgTx) IncidentsAt(ctx context.Context, eps []EpisodeStart) ([]IncidentAt, error) {
	if len(eps) == 0 {
		return nil, nil
	}
	p := dbgen.IncidentsAtParams{OrgID: pgUUID(t.org)}
	for _, e := range eps {
		p.RuleIds = append(p.RuleIds, pgUUID(e.Rule))
		p.LabelsHashes = append(p.LabelsHashes, e.LabelsHash[:])
		p.Ats = append(p.Ats, stamp(e.Start))
	}
	rows, err := t.q.IncidentsAt(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: incidents at: %w", err)
	}
	if len(rows) != len(eps) {
		return nil, fmt.Errorf("store: incidents at: %d rows for %d episodes", len(rows), len(eps))
	}
	out := make([]IncidentAt, 0, len(rows))
	for _, r := range rows {
		a := IncidentAt{Stamped: r.IncidentID.Valid, ToState: r.ToState, Member: uuidPtr(r.Member)}
		if a.Stamped {
			a.StampAt, a.Incident = r.StampAt.Time, uuid.UUID(r.IncidentID.Bytes)
		}
		out = append(out, a)
	}
	return out, nil
}

// IncidentRoute is the group key recorded for the incident at ref ("" and false: none).
func (t *OrgTx) IncidentRoute(ctx context.Context, inc uuid.UUID, ref string) (string, bool, error) {
	rows, err := t.q.IncidentRoute(ctx, dbgen.IncidentRouteParams{OrgID: pgUUID(t.org), IncidentID: pgUUID(inc), Ref: ref})
	if err != nil {
		return "", false, fmt.Errorf("store: incident route: %w", err)
	}
	if len(rows) == 0 {
		return "", false, nil
	}
	return rows[0], true, nil
}

// InsertIncidentRoute records the incident's group key at ref unless one is recorded.
func (t *OrgTx) InsertIncidentRoute(ctx context.Context, inc uuid.UUID, ref, key string, at time.Time, fence int64) error {
	if err := t.q.InsertIncidentRoute(ctx, dbgen.InsertIncidentRouteParams{OrgID: pgUUID(t.org), IncidentID: pgUUID(inc), Ref: ref, GroupKey: key,
		CreatedAt: stamp(at), Fencing: fence}); err != nil {
		return fmt.Errorf("store: insert incident route: %w", err)
	}
	return nil
}

// RouteFallback is an episode placed in its rule's fallback group at a reference.
type RouteFallback struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	Start      time.Time
	GroupKey   string
}

// InsertRouteFallback records an episode's fallback placement at ref.
func (t *OrgTx) InsertRouteFallback(ctx context.Context, f RouteFallback, ref string, at time.Time) error {
	if err := t.q.InsertRouteFallback(ctx, dbgen.InsertRouteFallbackParams{OrgID: pgUUID(t.org), RuleID: pgUUID(f.Rule), LabelsHash: f.LabelsHash[:],
		StartsAt: stamp(f.Start), Ref: ref, GroupKey: f.GroupKey, CreatedAt: stamp(at)}); err != nil {
		return fmt.Errorf("store: insert route fallback: %w", err)
	}
	return nil
}

// MemberFallbacks lists the fallback placements at ref of the incident's members, by start.
func (t *OrgTx) MemberFallbacks(ctx context.Context, inc uuid.UUID, ref string) ([]RouteFallback, error) {
	rows, err := t.q.MemberFallbacks(ctx, dbgen.MemberFallbacksParams{OrgID: pgUUID(t.org), IncidentID: pgUUID(inc), Ref: ref})
	if err != nil {
		return nil, fmt.Errorf("store: member fallbacks: %w", err)
	}
	out := make([]RouteFallback, 0, len(rows))
	for _, r := range rows {
		out = append(out, RouteFallback{Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash), Start: r.StartsAt.Time, GroupKey: r.GroupKey})
	}
	return out, nil
}

// PruneRouteFallbacks deletes the fallback placements recorded before before.
func (t *OrgTx) PruneRouteFallbacks(ctx context.Context, before time.Time) (int64, error) {
	n, err := t.q.PruneRouteFallbacks(ctx, dbgen.PruneRouteFallbacksParams{OrgID: pgUUID(t.org), Before: stamp(before)})
	if err != nil {
		return 0, fmt.Errorf("store: prune route fallbacks: %w", err)
	}
	return n, nil
}

// IncidentNumber is the organisation's incident's number (false: no such incident in the
// organisation).
func (t *OrgTx) IncidentNumber(ctx context.Context, inc uuid.UUID) (int64, bool, error) {
	rows, err := t.q.IncidentNumber(ctx, dbgen.IncidentNumberParams{OrgID: pgUUID(t.org), ID: pgUUID(inc)})
	if err != nil {
		return 0, false, fmt.Errorf("store: incident number: %w", err)
	}
	if len(rows) == 0 {
		return 0, false, nil
	}
	return rows[0], true, nil
}

// FirstUnsettledOpen is the id and visibility of the first transition event in (g, eb], consumed
// or not, of an alert with an open episode; ok is false when there is none.
func (t *OrgTx) FirstUnsettledOpen(ctx context.Context, g, eb int64) (int64, time.Time, bool, error) {
	rows, err := t.q.FirstUnsettledOpen(ctx, dbgen.FirstUnsettledOpenParams{OrgID: pgUUID(t.org), G: g, Eb: eb})
	if err != nil {
		return 0, time.Time{}, false, fmt.Errorf("store: first unsettled open: %w", err)
	}
	if len(rows) == 0 {
		return 0, time.Time{}, false, nil
	}
	return rows[0].ID, rows[0].Visible.Time, true, nil
}

// carriedJSON is a row's carried members, [] when none.
func carriedJSON(b []byte) []byte {
	if len(b) == 0 {
		return []byte("[]")
	}
	return b
}

// GroupKeyOf is the group's key, "" when there is no such group.
func (t *OrgTx) GroupKeyOf(ctx context.Context, group [32]byte) (string, error) {
	rows, err := t.q.GroupKeyOf(ctx, dbgen.GroupKeyOfParams{OrgID: pgUUID(t.org), GroupHash: group[:]})
	if err != nil {
		return "", fmt.Errorf("store: group key: %w", err)
	}
	if len(rows) == 0 {
		return "", nil
	}
	return rows[0], nil
}
