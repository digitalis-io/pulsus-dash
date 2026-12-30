package store

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The inhibition sources (#635 §4.1, T11 §4.6): each episode's instance labels and state over
// [From, To) (To nil: open). Every statement runs in the dispatcher's organisation-bound, fenced
// transaction and names org_id.

// SourceVersion is one inhibit_sources row.
type SourceVersion struct {
	Key         [24]byte
	Start, From time.Time
	To          *time.Time
	Rule        uuid.UUID
	State       string
	Labels      []byte
}

// SourceClose closes the open version of the episode (Key, Start) at At; a version that would be
// zero-length is deleted.
type SourceClose struct {
	Key       [24]byte
	Start, At time.Time
}

// SourceWrites are one transaction's source changes, applied in order: closes, in-place updates
// of open versions (a same-tick restatement), then new versions (upserted by key).
type SourceWrites struct {
	Close  []SourceClose
	Update []SourceVersion
	Open   []SourceVersion
}

// ErrSourceOverlap is a new version overlapping the open one of its alert key: the transaction rolls
// back.
var ErrSourceOverlap = errors.New("store: an inhibition source version overlaps another")

func sourceOf(key []byte, start, from pgtype.Timestamptz, rule pgtype.UUID, state, labels string) SourceVersion {
	v := SourceVersion{Start: start.Time.UTC(), From: from.Time.UTC(), Rule: uuid.UUID(rule.Bytes), State: state, Labels: []byte(labels)}
	copy(v.Key[:], key)
	return v
}

// OpenSourceVersions are the open versions of the alert keys.
func (t *OrgTx) OpenSourceVersions(ctx context.Context, keys [][24]byte) ([]SourceVersion, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	ks := make([][]byte, 0, len(keys))
	for i := range keys {
		ks = append(ks, keys[i][:])
	}
	rows, err := t.q.OpenSourceVersions(ctx, dbgen.OpenSourceVersionsParams{OrgID: pgUUID(t.org), AlertKeys: ks})
	if err != nil {
		return nil, fmt.Errorf("store: open source versions: %w", err)
	}
	out := make([]SourceVersion, 0, len(rows))
	for _, r := range rows {
		out = append(out, sourceOf(r.AlertKey, r.StartsAt, r.EffectiveFrom, r.RuleID, r.State, r.Labels))
	}
	return out, nil
}

// WriteInhibitSources applies w: the closes (a zero-length version deleted), the in-place updates,
// then the new versions. An ended version that a new one overlaps is cut back to its start (CutSources); one that overlaps an
// open one is ErrSourceOverlap.
func (t *OrgTx) WriteInhibitSources(ctx context.Context, w SourceWrites) error {
	if len(w.Close) > 0 {
		var keys [][]byte
		var starts, ats []pgtype.Timestamptz
		for i := range w.Close {
			c := &w.Close[i]
			keys, starts, ats = append(keys, c.Key[:]), append(starts, stamp(c.Start)), append(ats, stamp(c.At))
		}
		if err := t.q.DeleteZeroSources(ctx, dbgen.DeleteZeroSourcesParams{OrgID: pgUUID(t.org), AlertKeys: keys, Starts: starts, Ats: ats}); err != nil {
			return fmt.Errorf("store: delete zero sources: %w", err)
		}
		if err := t.q.CloseSources(ctx, dbgen.CloseSourcesParams{OrgID: pgUUID(t.org), AlertKeys: keys, Starts: starts, Ats: ats}); err != nil {
			return fmt.Errorf("store: close sources: %w", err)
		}
	}
	if len(w.Update) > 0 {
		p := dbgen.UpdateSourcesInPlaceParams{OrgID: pgUUID(t.org)}
		for i := range w.Update {
			u := &w.Update[i]
			p.AlertKeys, p.Starts, p.Froms = append(p.AlertKeys, u.Key[:]), append(p.Starts, stamp(u.Start)), append(p.Froms, stamp(u.From))
			p.States, p.Labels = append(p.States, u.State), append(p.Labels, string(u.Labels))
		}
		if err := t.q.UpdateSourcesInPlace(ctx, p); err != nil {
			return fmt.Errorf("store: update sources: %w", err)
		}
	}
	if len(w.Open) > 0 {
		p := dbgen.UpsertSourcesParams{OrgID: pgUUID(t.org)}
		for i := range w.Open {
			o := &w.Open[i]
			to := pgtype.Timestamptz{}
			if o.To != nil {
				to = stamp(*o.To)
			}
			p.AlertKeys, p.Starts, p.Froms, p.Tos = append(p.AlertKeys, o.Key[:]), append(p.Starts, stamp(o.Start)), append(p.Froms, stamp(o.From)),
				append(p.Tos, to)
			p.RuleIds, p.States, p.Labels = append(p.RuleIds, pgUUID(o.Rule)), append(p.States, o.State), append(p.Labels, string(o.Labels))
		}
		if err := t.q.CutSources(ctx, dbgen.CutSourcesParams{OrgID: pgUUID(t.org), AlertKeys: p.AlertKeys, Froms: p.Froms}); err != nil {
			return fmt.Errorf("store: cut sources: %w", err)
		}
		n, err := t.q.UpsertSources(ctx, p)
		if err != nil {
			return fmt.Errorf("store: upsert sources: %w", err)
		}
		if n != int64(len(w.Open)) {
			return fmt.Errorf("%w (%d of %d written)", ErrSourceOverlap, n, len(w.Open))
		}
	}
	return nil
}

// SourcesAt are the versions in effect at w.
func (t *OrgTx) SourcesAt(ctx context.Context, w time.Time) ([]SourceVersion, error) {
	rows, err := t.q.SourcesAt(ctx, dbgen.SourcesAtParams{OrgID: pgUUID(t.org), W: stamp(w)})
	if err != nil {
		return nil, fmt.Errorf("store: sources at: %w", err)
	}
	out := make([]SourceVersion, 0, len(rows))
	for _, r := range rows {
		out = append(out, sourceOf(r.AlertKey, r.StartsAt, r.EffectiveFrom, r.RuleID, r.State, r.Labels))
	}
	return out, nil
}

// SourcesOf are the versions of the alert keys in effect at w.
func (t *OrgTx) SourcesOf(ctx context.Context, keys [][24]byte, w time.Time) ([]SourceVersion, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	ks := make([][]byte, 0, len(keys))
	for i := range keys {
		ks = append(ks, keys[i][:])
	}
	rows, err := t.q.SourcesOf(ctx, dbgen.SourcesOfParams{OrgID: pgUUID(t.org), AlertKeys: ks, W: stamp(w)})
	if err != nil {
		return nil, fmt.Errorf("store: sources of: %w", err)
	}
	out := make([]SourceVersion, 0, len(rows))
	for _, r := range rows {
		out = append(out, sourceOf(r.AlertKey, r.StartsAt, r.EffectiveFrom, r.RuleID, r.State, r.Labels))
	}
	return out, nil
}

// LockRulesShare holds the rules' rows FOR SHARE until COMMIT, in byte order of the uids.
func (t *OrgTx) LockRulesShare(ctx context.Context, rules []uuid.UUID) error {
	if len(rules) == 0 {
		return nil
	}
	if err := t.q.LockRulesShare(ctx, dbgen.LockRulesShareParams{OrgID: pgUUID(t.org), RuleIds: pgUUIDs(rules)}); err != nil {
		return fmt.Errorf("store: lock rules: %w", err)
	}
	return nil
}

// RulesIneligibleAt are the rules deleted at w (a deletion at or before w, or a recorded deletion
// holding w).
func (t *OrgTx) RulesIneligibleAt(ctx context.Context, rules []uuid.UUID, w time.Time) (map[uuid.UUID]bool, error) {
	out := map[uuid.UUID]bool{}
	if len(rules) == 0 {
		return out, nil
	}
	ids, err := t.q.RulesIneligibleAt(ctx, dbgen.RulesIneligibleAtParams{OrgID: pgUUID(t.org), RuleIds: pgUUIDs(rules), W: stamp(w)})
	if err != nil {
		return nil, fmt.Errorf("store: rules deleted at: %w", err)
	}
	for _, id := range ids {
		out[uuid.UUID(id.Bytes)] = true
	}
	return out, nil
}

// RuleHeadsAt are the rules' routing heads in effect at w (a missing rule is absent).
func (t *OrgTx) RuleHeadsAt(ctx context.Context, rules []uuid.UUID, w time.Time) (map[uuid.UUID]RoutingRuleHead, error) {
	out := map[uuid.UUID]RoutingRuleHead{}
	if len(rules) == 0 {
		return out, nil
	}
	rows, err := t.q.RuleHeadsAt(ctx, dbgen.RuleHeadsAtParams{OrgID: pgUUID(t.org), RuleIds: pgUUIDs(rules), W: stamp(w)})
	if err != nil {
		return nil, fmt.Errorf("store: rule heads at: %w", err)
	}
	for _, r := range rows {
		id := uuid.UUID(r.ID.Bytes)
		out[id] = RoutingRuleHead{ID: id, UID: r.Uid, Title: r.Title, Sev: r.Severity}
	}
	return out, nil
}

// SourcesFloor is the prune floor F: the least of now, every group's next and deferred deadline
// and the visibility of every unconsumed event (§4.1).
func (t *OrgTx) SourcesFloor(ctx context.Context, now time.Time) (time.Time, error) {
	f, err := t.q.SourcesFloor(ctx, dbgen.SourcesFloorParams{OrgID: pgUUID(t.org), Now: stamp(now)})
	if err != nil {
		return time.Time{}, fmt.Errorf("store: sources floor: %w", err)
	}
	return f.Time.UTC(), nil
}

// PruneInhibitSources deletes at most n versions ended before floor.
func (t *OrgTx) PruneInhibitSources(ctx context.Context, floor time.Time, n int) (int64, error) {
	c, err := t.q.PruneInhibitSources(ctx, dbgen.PruneInhibitSourcesParams{OrgID: pgUUID(t.org), Floor: stamp(floor), N: int32(min(n, 1<<30))}) //nolint:gosec // bounded
	if err != nil {
		return 0, fmt.Errorf("store: prune sources: %w", err)
	}
	return c, nil
}

// BackfillInhibitSources writes one version of each episode open or ended at or after floor whose
// key has none, and marks the organisation's sources ready (an upgrade, §4.1).
func (t *OrgTx) BackfillInhibitSources(ctx context.Context, floor time.Time) (int64, error) {
	n, err := t.q.BackfillInhibitSources(ctx, dbgen.BackfillInhibitSourcesParams{OrgID: pgUUID(t.org), Floor: stamp(floor)})
	if err != nil {
		return 0, fmt.Errorf("store: backfill sources: %w", err)
	}
	if err := t.q.SetSourcesReady(ctx, pgUUID(t.org)); err != nil {
		return 0, fmt.Errorf("store: sources ready: %w", err)
	}
	return n, nil
}

// InhibitedCopy is a copy's inhibiting rule at its group's decision ("" none).
type InhibitedCopy struct {
	Key   [24]byte
	Start time.Time
	By    string
}

// SetInhibitedBy records the copies' inhibiting rules in the group.
func (t *OrgTx) SetInhibitedBy(ctx context.Context, group [32]byte, rows []InhibitedCopy) error {
	if len(rows) == 0 {
		return nil
	}
	p := dbgen.SetInhibitedByParams{OrgID: pgUUID(t.org), GroupHash: group[:]}
	for i := range rows {
		p.AlertKeys, p.Starts, p.Vals = append(p.AlertKeys, rows[i].Key[:]), append(p.Starts, stamp(rows[i].Start)), append(p.Vals, rows[i].By)
	}
	if err := t.q.SetInhibitedBy(ctx, p); err != nil {
		return fmt.Errorf("store: set inhibited by: %w", err)
	}
	return nil
}

// RuleRoute is a rule_routes row: a rule placed at a route of the routed version.
type RuleRoute struct {
	Rule  uuid.UUID
	Route string
}

// UpsertRuleRoutes records the rules' routes seen at seen (moved at most hourly).
func (t *OrgTx) UpsertRuleRoutes(ctx context.Context, rows []RuleRoute, seen time.Time) error {
	if len(rows) == 0 {
		return nil
	}
	dup := map[RuleRoute]bool{}
	p := dbgen.UpsertRuleRoutesParams{OrgID: pgUUID(t.org), Seen: stamp(seen)}
	for _, r := range rows {
		if dup[r] {
			continue
		}
		dup[r] = true
		p.RuleIds, p.RouteIds = append(p.RuleIds, pgUUID(r.Rule)), append(p.RouteIds, r.Route)
	}
	if err := t.q.UpsertRuleRoutes(ctx, p); err != nil {
		return fmt.Errorf("store: rule routes: %w", err)
	}
	return nil
}

// PruneRuleRoutes deletes at most n rows of rules deleted before cut, or of route ids not in keep
// not seen since cut.
func (t *OrgTx) PruneRuleRoutes(ctx context.Context, keep []string, cut time.Time, n int) (int64, error) {
	if keep == nil {
		keep = []string{}
	}
	c, err := t.q.PruneRuleRoutes(ctx, dbgen.PruneRuleRoutesParams{OrgID: pgUUID(t.org), Keep: keep, Cut: stamp(cut), N: int32(min(n, 1<<30))}) //nolint:gosec // bounded
	if err != nil {
		return 0, fmt.Errorf("store: prune rule routes: %w", err)
	}
	return c, nil
}

// RuleRoutesAt are the rule_routes rows at the route ids.
func (t *OrgTx) RuleRoutesAt(ctx context.Context, routes []string) ([]RuleRoute, error) {
	if len(routes) == 0 {
		return nil, nil
	}
	rows, err := t.q.RuleRoutesAt(ctx, dbgen.RuleRoutesAtParams{OrgID: pgUUID(t.org), RouteIds: routes})
	if err != nil {
		return nil, fmt.Errorf("store: rule routes at: %w", err)
	}
	out := make([]RuleRoute, 0, len(rows))
	for _, r := range rows {
		out = append(out, RuleRoute{Rule: uuid.UUID(r.RuleID.Bytes), Route: r.RouteID})
	}
	return out, nil
}

// DispatchCut is the organisation's durable cut (§4.4): Active with its target, boundary, E_B and
// the last alert key placed (nil before the first chunk); and whether its sources are ready.
type DispatchCut struct {
	Active       bool
	Target       int64
	B            time.Time
	EB           int64
	Cursor       []byte
	SourcesReady bool
	// Planned: its plan is written whole (A1-3).
	Planned bool
}

// DispatchCut reads the cut row (zero when the organisation has no dispatch state).
func (t *OrgTx) DispatchCut(ctx context.Context) (DispatchCut, error) {
	rows, err := t.q.DispatchCut(ctx, pgUUID(t.org))
	if err != nil {
		return DispatchCut{}, fmt.Errorf("store: dispatch cut: %w", err)
	}
	if len(rows) == 0 {
		return DispatchCut{}, nil
	}
	r := rows[0]
	c := DispatchCut{SourcesReady: r.SourcesReady, Cursor: r.CutCursor, Planned: r.CutPlanned}
	if r.CutTarget.Valid {
		c.Active, c.Target, c.B, c.EB = true, r.CutTarget.Int64, r.CutB.Time.UTC(), r.CutEb.Int64
	}
	return c, nil
}

// StartCut records the cut to target at b with E_B eb.
func (t *OrgTx) StartCut(ctx context.Context, target int64, b time.Time, eb int64) error {
	err := t.q.StartCut(ctx, dbgen.StartCutParams{OrgID: pgUUID(t.org), Target: pgtype.Int8{Int64: target, Valid: true}, B: stamp(b),
		Eb: pgtype.Int8{Int64: eb, Valid: true}})
	if err != nil {
		return fmt.Errorf("store: start cut: %w", err)
	}
	return nil
}

// AdvanceCut records the last alert key the cut placed.
func (t *OrgTx) AdvanceCut(ctx context.Context, cursor [24]byte) error {
	if err := t.q.AdvanceCut(ctx, dbgen.AdvanceCutParams{OrgID: pgUUID(t.org), Cursor: cursor[:]}); err != nil {
		return fmt.Errorf("store: advance cut: %w", err)
	}
	return nil
}

// EndCut clears the cut and deletes its plan.
func (t *OrgTx) EndCut(ctx context.Context) error {
	if err := t.q.EndCut(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: end cut: %w", err)
	}
	return t.DeleteCutPlan(ctx)
}

// DeleteCutPlan deletes the organisation's cut plan (a partial plan is replanned).
func (t *OrgTx) DeleteCutPlan(ctx context.Context) error {
	if err := t.q.DeleteCutPlan(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: delete cut plan: %w", err)
	}
	return nil
}

// SetCutPlanned records that the cut's plan is written whole.
func (t *OrgTx) SetCutPlanned(ctx context.Context) error {
	if err := t.q.SetCutPlanned(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: cut planned: %w", err)
	}
	return nil
}

// CutFrozen reports whether the organisation is in a chunked cut, holding its dispatch state
// FOR SHARE until COMMIT (A1-2).
func (t *OrgTx) CutFrozen(ctx context.Context) (bool, error) {
	rows, err := t.q.CutFrozen(ctx, pgUUID(t.org))
	if err != nil {
		return false, fmt.Errorf("store: cut frozen: %w", err)
	}
	return len(rows) > 0 && rows[0], nil
}

// PlanRow is one row of a cut plan (A1-3): a copy of an open episode kept (with its new route
// ids), added (with its group and, at an incident node, its incident or its rule fallback),
// dropped, or ended at EndsAt (a deleted rule's).
type PlanRow struct {
	Key         [24]byte
	Start       time.Time
	Group       [32]byte
	Op          string
	RouteIDs    []string
	GroupKey    string
	Ref         string
	GroupLabels []byte
	NextFlushAt *time.Time
	Incident    *uuid.UUID
	Fallback    bool
	EndsAt      *time.Time
}

func optStamp(p *time.Time) pgtype.Timestamptz {
	if p == nil {
		return pgtype.Timestamptz{}
	}
	return stamp(*p)
}

// InsertCutPlan writes plan rows of the cut to target.
func (t *OrgTx) InsertCutPlan(ctx context.Context, target int64, rows []PlanRow) error {
	if len(rows) == 0 {
		return nil
	}
	p := dbgen.InsertCutPlanParams{OrgID: pgUUID(t.org), Target: target}
	for i := range rows {
		r := &rows[i]
		inc := pgtype.UUID{}
		if r.Incident != nil {
			inc = pgUUID(*r.Incident)
		}
		p.AlertKeys, p.Starts, p.GroupHashes, p.Ops = append(p.AlertKeys, r.Key[:]), append(p.Starts, stamp(r.Start)), append(p.GroupHashes, r.Group[:]),
			append(p.Ops, r.Op)
		p.RouteIds, p.GroupKeys, p.Refs, p.GroupLabels = append(p.RouteIds, strings.Join(r.RouteIDs, ",")), append(p.GroupKeys, r.GroupKey),
			append(p.Refs, r.Ref), append(p.GroupLabels, string(r.GroupLabels))
		p.NextFlushes, p.Incidents, p.Fallbacks, p.Ends = append(p.NextFlushes, optStamp(r.NextFlushAt)), append(p.Incidents, inc),
			append(p.Fallbacks, r.Fallback), append(p.Ends, optStamp(r.EndsAt))
	}
	if err := t.q.InsertCutPlan(ctx, p); err != nil {
		return fmt.Errorf("store: insert cut plan: %w", err)
	}
	return nil
}

// CutPlanChunk is the plan rows of the next n planned alert keys after cursor (nil: from the
// first), in key order, with the number of keys.
func (t *OrgTx) CutPlanChunk(ctx context.Context, target int64, cursor []byte, n int) ([]PlanRow, int, error) {
	if cursor == nil {
		cursor = []byte{}
	}
	rows, err := t.q.CutPlanChunk(ctx, dbgen.CutPlanChunkParams{OrgID: pgUUID(t.org), Target: target, Cursor: cursor, N: int32(min(n, 1<<30))}) //nolint:gosec // bounded
	if err != nil {
		return nil, 0, fmt.Errorf("store: cut plan chunk: %w", err)
	}
	out := make([]PlanRow, 0, len(rows))
	keys := 0
	for i, r := range rows {
		p := PlanRow{Start: r.StartsAt.Time.UTC(), Op: r.Op, RouteIDs: routeIDs(r.RouteIds), GroupKey: r.GroupKey, Ref: r.Ref, Fallback: r.Fallback,
			NextFlushAt: stampPtr(r.NextFlushAt), EndsAt: stampPtr(r.EndsAt)}
		if r.GroupLabels != "" {
			p.GroupLabels = []byte(r.GroupLabels)
		}
		copy(p.Key[:], r.AlertKey)
		copy(p.Group[:], r.GroupHash)
		if r.IncidentID.Valid {
			id := uuid.UUID(r.IncidentID.Bytes)
			p.Incident = &id
		}
		if i == 0 || !bytes.Equal(rows[i-1].AlertKey, r.AlertKey) {
			keys++
		}
		out = append(out, p)
	}
	return out, keys, nil
}

// OrgOpenKeyCount is the organisation's number of open alert keys.
func (t *OrgTx) OrgOpenKeyCount(ctx context.Context) (int64, error) {
	n, err := t.q.OrgOpenKeyCount(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: open key count: %w", err)
	}
	return n, nil
}

// OrgOpenEpisodesBetween locks and returns the open copies of the alert keys in (lo, hi], in
// alert-key order.
func (t *OrgTx) OrgOpenEpisodesBetween(ctx context.Context, lo, hi []byte) ([]EpisodeRow, error) {
	if lo == nil {
		lo = []byte{}
	}
	rows, err := t.q.OrgOpenEpisodesBetween(ctx, dbgen.OrgOpenEpisodesBetweenParams{OrgID: pgUUID(t.org), Lo: lo, Hi: hi})
	if err != nil {
		return nil, fmt.Errorf("store: open episodes between: %w", err)
	}
	out := make([]EpisodeRow, 0, len(rows))
	for _, r := range rows {
		e := episodeOf(r.GroupHash, r.AlertKey, r.StartsAt, r.State, r.RuleID, r.Labels, r.EndsAt, r.EventID, r.Origin)
		e.RouteIDs, e.Ref, e.MutedBy = routeIDs(r.RouteIds), r.Ref, r.MutedBy
		out = append(out, e)
	}
	return out, nil
}

// OrgOpenEpisodesRead returns every open copy of the organisation, unlocked, in alert-key order (a
// plan's snapshot read).
func (t *OrgTx) OrgOpenEpisodesRead(ctx context.Context) ([]EpisodeRow, error) {
	rows, err := t.q.OrgOpenEpisodesRead(ctx, pgUUID(t.org))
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

// PendingHeartbeats locks and returns at most n unconsumed heartbeat ticks of the organisation.
func (t *OrgTx) PendingHeartbeats(ctx context.Context, n int) ([]DispatchEvent, error) {
	rows, err := t.q.PendingHeartbeats(ctx, dbgen.PendingHeartbeatsParams{OrgID: pgUUID(t.org), N: int32(min(max(n, 0), 1<<20))}) // #nosec G115 -- bounded
	if err != nil {
		return nil, fmt.Errorf("store: pending heartbeats: %w", err)
	}
	out := make([]DispatchEvent, 0, len(rows))
	for _, r := range rows {
		e := DispatchEvent{ID: r.ID, Rule: uuid.UUID(r.RuleID.Bytes), HasRule: r.RuleID.Valid, Kind: r.Kind, Body: []byte(r.Body), Visible: r.Visible.Time}
		copy(e.LabelsHash[:], r.LabelsHash)
		out = append(out, e)
	}
	return out, nil
}

// UsedByRule is a live rule as used-by evaluates it: its uid, title and head spec labels, severity and
// notify.
type UsedByRule struct {
	ID         uuid.UUID
	UID, Title string
	Labels     []byte
	Severity   string
	Notify     bool
}

// UsedByRules are the live rules the read set allows, by uid.
func (t *OrgTx) UsedByRules(ctx context.Context, read core.RuleSet) ([]UsedByRule, error) {
	all, ids, teams, err := readSet(read)
	if err != nil {
		return nil, err
	}
	rows, err := t.q.UsedByRules(ctx, dbgen.UsedByRulesParams{OrgID: pgUUID(t.org), ReadAll: all, ReadIds: ids, ReadTeams: teams})
	if err != nil {
		return nil, fmt.Errorf("store: used-by rules: %w", err)
	}
	out := make([]UsedByRule, 0, len(rows))
	for _, r := range rows {
		out = append(out, UsedByRule{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Title: r.Title, Labels: []byte(r.Labels), Severity: r.Severity, Notify: r.Notify})
	}
	return out, nil
}

// UsedByGroups counts the groups placed under the contact point uid (with isDefault, also @default).
func (t *OrgTx) UsedByGroups(ctx context.Context, uid string, isDefault bool) (int64, error) {
	n, err := t.q.UsedByGroups(ctx, dbgen.UsedByGroupsParams{OrgID: pgUUID(t.org), Uid: uid, IsDefault: isDefault})
	if err != nil {
		return 0, fmt.Errorf("store: used-by groups: %w", err)
	}
	return n, nil
}
