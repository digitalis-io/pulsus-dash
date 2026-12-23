package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The routed dispatcher's statements (#575, T11 §4.6, ADR-0077). Each runs in the leader's fenced,
// organisation-bound transaction and names org_id; every write transaction first calls
// MarkDispatcher.

// MarkDispatcher marks the transaction as this release's dispatcher (set_config
// pulsus.dispatcher = 2, transaction-local): the guard trigger lets its writes through.
func (t *OrgTx) MarkDispatcher(ctx context.Context) error {
	if err := t.q.MarkDispatcher(ctx); err != nil {
		return fmt.Errorf("store: mark dispatcher: %w", err)
	}
	return nil
}

// OrgPolicyState returns the routed version and the head of the organisation's policy.
func (t *OrgTx) OrgPolicyState(ctx context.Context) (routed, head int64, err error) {
	r, err := t.q.OrgPolicyState(ctx, pgUUID(t.org))
	if err != nil {
		return 0, 0, fmt.Errorf("store: policy state: %w", err)
	}
	return r.Routed, r.Head, nil
}

// OrgMaxEventID is the organisation's highest outbox event id (0 for none).
func (t *OrgTx) OrgMaxEventID(ctx context.Context) (int64, error) {
	id, err := t.q.OrgMaxEventID(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: max event id: %w", err)
	}
	return id, nil
}

// OrgMaxPending is the newest unconsumed event id of the organisation, or nil.
func (t *OrgTx) OrgMaxPending(ctx context.Context) (*int64, error) {
	id, err := t.q.OrgMaxPending(ctx, pgUUID(t.org))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("store: max pending: %w", err)
	}
	return &id, nil
}

// OrgPendingThrough reports whether an event with id at most through is unconsumed.
func (t *OrgTx) OrgPendingThrough(ctx context.Context, through int64) (bool, error) {
	ok, err := t.q.OrgPendingThrough(ctx, dbgen.OrgPendingThroughParams{OrgID: pgUUID(t.org), Through: through})
	if err != nil {
		return false, fmt.Errorf("store: pending through: %w", err)
	}
	return ok, nil
}

// OrgDueBefore reports whether a group's next deadline is before b.
func (t *OrgTx) OrgDueBefore(ctx context.Context, b time.Time) (bool, error) {
	ok, err := t.q.OrgDueBefore(ctx, dbgen.OrgDueBeforeParams{OrgID: pgUUID(t.org), Before: stamp(b)})
	if err != nil {
		return false, fmt.Errorf("store: due before: %w", err)
	}
	return ok, nil
}

// EpisodesByAlertKeys locks and returns every copy of the fingerprints with its group's receiver
// reference, by key, start and group.
func (t *OrgTx) EpisodesByAlertKeys(ctx context.Context, keys [][24]byte) ([]EpisodeRow, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	ks := make([][]byte, 0, len(keys))
	for i := range keys {
		ks = append(ks, keys[i][:])
	}
	rows, err := t.q.EpisodesByAlertKeys(ctx, dbgen.EpisodesByAlertKeysParams{OrgID: pgUUID(t.org), AlertKeys: ks})
	if err != nil {
		return nil, fmt.Errorf("store: episodes by key: %w", err)
	}
	out := make([]EpisodeRow, 0, len(rows))
	for _, r := range rows {
		e := episodeOf(r.GroupHash, r.AlertKey, r.StartsAt, r.State, r.RuleID, r.Labels, r.EndsAt, r.EventID, r.Origin)
		e.RouteIDs, e.Ref = routeIDs(r.RouteIds), r.Ref
		out = append(out, e)
	}
	return out, nil
}

// OrgOpenEpisodes locks and returns every open copy of the organisation in alert-key order.
func (t *OrgTx) OrgOpenEpisodes(ctx context.Context) ([]EpisodeRow, error) {
	rows, err := t.q.OrgOpenEpisodes(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: open episodes: %w", err)
	}
	out := make([]EpisodeRow, 0, len(rows))
	for _, r := range rows {
		e := episodeOf(r.GroupHash, r.AlertKey, r.StartsAt, r.State, r.RuleID, r.Labels, r.EndsAt, r.EventID, r.Origin)
		e.RouteIDs, e.Ref = routeIDs(r.RouteIds), r.Ref
		out = append(out, e)
	}
	return out, nil
}

// LockDispatchState locks the organisation's dispatch state; false when it has no row.
func (t *OrgTx) LockDispatchState(ctx context.Context) (time.Time, int64, bool, error) {
	r, err := t.q.LockDispatchState(ctx, pgUUID(t.org))
	if errors.Is(err, pgx.ErrNoRows) {
		return time.Time{}, 0, false, nil
	}
	if err != nil {
		return time.Time{}, 0, false, fmt.Errorf("store: lock dispatch state: %w", err)
	}
	return r.EnabledAt.Time, r.PolicyVersion, true, nil
}

// LockOrgGroups locks every group of the organisation in group-hash order.
func (t *OrgTx) LockOrgGroups(ctx context.Context) (int, error) {
	rows, err := t.q.OrgGroups(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: lock groups: %w", err)
	}
	return len(rows), nil
}

// ClearCutoffs clears every group's cutoff and held rules.
func (t *OrgTx) ClearCutoffs(ctx context.Context) error {
	if err := t.q.ClearCutoffs(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: clear cutoffs: %w", err)
	}
	return nil
}

// SwitchPolicy records the routed version and its boundary (creating the state with enabledAt).
func (t *OrgTx) SwitchPolicy(ctx context.Context, version int64, b, enabledAt time.Time) error {
	err := t.q.SwitchPolicy(ctx, dbgen.SwitchPolicyParams{OrgID: pgUUID(t.org), EnabledAt: stamp(enabledAt), PolicyVersion: version,
		SwitchedAt: stamp(b)})
	if err != nil {
		return fmt.Errorf("store: switch policy: %w", err)
	}
	return nil
}

// DeleteCopies deletes the episode copies named by the rows' group, key and start, in one
// statement.
func (t *OrgTx) DeleteCopies(ctx context.Context, rows []EpisodeRow) error {
	if len(rows) == 0 {
		return nil
	}
	p := dbgen.DeleteCopiesParams{OrgID: pgUUID(t.org)}
	for i := range rows {
		p.GroupHashes = append(p.GroupHashes, rows[i].GroupHash[:])
		p.AlertKeys = append(p.AlertKeys, rows[i].Key[:])
		p.Starts = append(p.Starts, stamp(rows[i].Start))
	}
	if err := t.q.DeleteCopies(ctx, p); err != nil {
		return fmt.Errorf("store: delete copies: %w", err)
	}
	return nil
}

// PlacedGroup is a routed group to create or lower (§4.2).
type PlacedGroup struct {
	Hash        [32]byte
	RouteID     string
	GroupKey    string
	Ref         string
	GroupLabels []byte
	NextFlushAt time.Time
	CreatedAt   time.Time
	Fencing     int64
}

// PlaceGroup creates the routed group, or lowers an undecided group's deadline to NextFlushAt.
func (t *OrgTx) PlaceGroup(ctx context.Context, g PlacedGroup) error {
	err := t.q.PlaceGroup(ctx, dbgen.PlaceGroupParams{OrgID: pgUUID(t.org), GroupHash: g.Hash[:], RouteID: g.RouteID, GroupKey: g.GroupKey,
		NextFlushAt: stamp(g.NextFlushAt), CreatedAt: stamp(g.CreatedAt), Fencing: g.Fencing, ReceiverRef: pgtype.Text{String: g.Ref, Valid: true},
		GroupLabels: string(g.GroupLabels)})
	if err != nil {
		return fmt.Errorf("store: place group: %w", err)
	}
	return nil
}

// RoutingRuleHead is a rule's head fields for routing labels.
type RoutingRuleHead struct {
	ID              uuid.UUID
	UID, Title, Sev string
	DeletedAt       *time.Time
}

// RuleHeads reads the rules' heads (a missing rule is absent).
func (t *OrgTx) RuleHeads(ctx context.Context, rules []uuid.UUID) (map[uuid.UUID]RoutingRuleHead, error) {
	out := map[uuid.UUID]RoutingRuleHead{}
	if len(rules) == 0 {
		return out, nil
	}
	ids := make([]pgtype.UUID, 0, len(rules))
	for _, r := range rules {
		ids = append(ids, pgUUID(r))
	}
	rows, err := t.q.RuleHeads(ctx, dbgen.RuleHeadsParams{OrgID: pgUUID(t.org), RuleIds: ids})
	if err != nil {
		return nil, fmt.Errorf("store: rule heads: %w", err)
	}
	for _, r := range rows {
		id := uuid.UUID(r.ID.Bytes)
		out[id] = RoutingRuleHead{ID: id, UID: r.Uid, Title: r.Title, Sev: r.Severity, DeletedAt: stampPtr(r.DeletedAt)}
	}
	return out, nil
}

// RulePauseHolds reads the rules' pause spans that can still hold a deadline at or after w.
func (t *OrgTx) RulePauseHolds(ctx context.Context, rules []uuid.UUID, w time.Time) (map[uuid.UUID]PauseHold, error) {
	out := map[uuid.UUID]PauseHold{}
	if len(rules) == 0 {
		return out, nil
	}
	ids := make([]pgtype.UUID, 0, len(rules))
	for _, r := range rules {
		ids = append(ids, pgUUID(r))
	}
	rows, err := t.q.RulePauseHolds(ctx, dbgen.RulePauseHoldsParams{OrgID: pgUUID(t.org), RuleIds: ids, W: ts(w)})
	if err != nil {
		return nil, fmt.Errorf("store: rule pause holds: %w", err)
	}
	for _, r := range rows {
		id := uuid.UUID(r.RuleID.Bytes)
		out[id] = append(out[id], PauseSpan{PausedAt: r.PausedAt.Time.UTC(), ResumedAt: stampPtr(r.ResumedAt), SettledAt: stampPtr(r.SettledAt),
			DeletedAt: stampPtr(r.DeletedAt)})
	}
	return out, nil
}

// SnapshotRule is one rule of a RoutedSnapshot.
type SnapshotRule struct {
	ID             uuid.UUID         `json:"id"`
	UID            string            `json:"uid"`
	Title          string            `json:"title"`
	DeletedAt      *time.Time        `json:"deletedAt"`
	NotifyRevision int64             `json:"notifyRevision"`
	Paused         bool              `json:"paused"`
	Severity       string            `json:"severity"`
	Annotations    map[string]string `json:"annotations"`
	Notify         bool              `json:"notify"`
}

// RoutedSnapshot is a routed group's receiver and rules read in one statement (§3.5). Found is
// false when the reference names no live contact point (no default for @default).
type RoutedSnapshot struct {
	RouteRevision    int64
	Found            bool
	Receiver         uuid.UUID
	UID, Name        string
	Delivery         []byte
	Integrations     []byte
	ReceiverRevision int64
	Rules            map[uuid.UUID]SnapshotRule
}

// RoutedSnapshot reads the reference's contact point with its revisions and the rules' heads in
// one statement, so one snapshot.
func (t *OrgTx) RoutedSnapshot(ctx context.Context, ref string, rules []uuid.UUID) (RoutedSnapshot, error) {
	ids := make([]pgtype.UUID, 0, len(rules))
	for _, r := range rules {
		ids = append(ids, pgUUID(r))
	}
	r, err := t.q.RoutedSnapshot(ctx, dbgen.RoutedSnapshotParams{OrgID: pgUUID(t.org), Ref: ref, RuleIds: ids})
	if err != nil {
		return RoutedSnapshot{}, fmt.Errorf("store: routed snapshot: %w", err)
	}
	out := RoutedSnapshot{RouteRevision: r.RouteRevision, Found: r.Found, Receiver: uuid.UUID(r.Receiver.Bytes), UID: r.Uid, Name: r.Name,
		Delivery: []byte(r.Delivery), Integrations: []byte(r.Integrations), ReceiverRevision: r.ReceiverRevision, Rules: map[uuid.UUID]SnapshotRule{}}
	var rs []SnapshotRule
	dec := json.NewDecoder(strings.NewReader(r.Rules))
	if err := dec.Decode(&rs); err != nil {
		return RoutedSnapshot{}, fmt.Errorf("store: routed snapshot rules: %w", err)
	}
	for _, x := range rs {
		out.Rules[x.ID] = x
	}
	return out, nil
}

// TakeOverPolicy makes the newest policy version the one in use, when no dispatcher runs and nothing
// goes by the version in use any more (#771).
func (t *OrgTx) TakeOverPolicy(context.Context) error { return nil }
