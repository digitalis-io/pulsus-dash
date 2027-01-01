package store

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The board overlay statements (#526 part A, T16-035): the reads of one overlay request, each in
// the caller's organisation-bound READ ONLY snapshot. Every statement names org_id (T11-002).

// OverlayLink is one link of a board to a live rule, with the rule's head fields: Condition is the
// head spec's condition (JSON), QueryRefs its queries' refs in spec order, Drift "" unless drifted.
type OverlayLink struct {
	Rule             uuid.UUID
	Panel            string
	Refs             []string
	LinkState, Drift string
	UID, Kind, Title string
	OwnerTeam        string // the head spec's ownerTeam, in the read's snapshot (#530)
	Paused           bool
	Missing          bool // the last evaluation found no data, and that is not what the rule looks for
	Severity, For    string
	Condition        []byte
	QueryRefs        []string
}

// BoardLinkBatch reads at most limit links of the board to live rules, not unlinked, strictly
// after (afterRule, afterPanel), in (rule, panel) order.
func (t *OrgTx) BoardLinkBatch(ctx context.Context, board string, afterRule uuid.UUID, afterPanel string, limit int) ([]OverlayLink, error) {
	rows, err := t.q.BoardLinkBatch(ctx, dbgen.BoardLinkBatchParams{OrgID: pgUUID(t.org), BoardUid: board, AfterRule: pgUUID(afterRule),
		AfterPanel: afterPanel, Lim: limit32(limit)})
	if err != nil {
		return nil, fmt.Errorf("store: board link batch: %w", err)
	}
	out := make([]OverlayLink, 0, len(rows))
	for _, r := range rows {
		out = append(out, OverlayLink{Rule: uuid.UUID(r.RuleID.Bytes), Panel: r.PanelID, Refs: r.Refs, LinkState: r.LinkState, Drift: r.Drift,
			UID: r.Uid, Kind: r.Kind, Title: r.Title, OwnerTeam: r.OwnerTeam, Paused: r.Paused, Missing: r.Missing, Severity: r.Severity, For: r.ForDur, Condition: []byte(r.Condition),
			QueryRefs: r.QueryRefs})
	}
	return out, nil
}

// RuleQueries is one live rule with its head's fields (#647, the Explore overlay read): Tenant is
// the head spec's tenant binding slug ("" for none), Condition and Queries its condition and
// queries as JSON.
type RuleQueries struct {
	Rule                        uuid.UUID
	UID, Kind, Title, OwnerTeam string
	Severity, For, Tenant       string
	Paused, Missing             bool
	Condition, Queries          []byte
}

// LiveRuleQueryBatch reads at most limit live rules of the organisation strictly after after, in
// id order.
func (t *OrgTx) LiveRuleQueryBatch(ctx context.Context, after uuid.UUID, limit int) ([]RuleQueries, error) {
	rows, err := t.q.LiveRuleQueryBatch(ctx, dbgen.LiveRuleQueryBatchParams{OrgID: pgUUID(t.org), AfterRule: pgUUID(after), Lim: limit32(limit)})
	if err != nil {
		return nil, fmt.Errorf("store: live rule query batch: %w", err)
	}
	out := make([]RuleQueries, 0, len(rows))
	for _, r := range rows {
		out = append(out, RuleQueries{Rule: uuid.UUID(r.RuleID.Bytes), UID: r.Uid, Kind: r.Kind, Title: r.Title, OwnerTeam: r.OwnerTeam,
			Severity: r.Severity, For: r.ForDur, Tenant: r.Tenant, Paused: r.Paused, Missing: r.Missing, Condition: []byte(r.Condition), Queries: []byte(r.Queries)})
	}
	return out, nil
}

// InstanceCount is one group of a rule's live instances: state, flags & 6 and how many.
type InstanceCount struct {
	Rule  uuid.UUID
	State string
	Flags int16
	N     int64
	// Stopped are those of them whose data stopped (core.DataStopped), nil: none.
	Stopped *core.DataStopped
}

// RuleInstanceCounts counts the given rules' live instances by state and flags & 6.
func (t *OrgTx) RuleInstanceCounts(ctx context.Context, rules []uuid.UUID) ([]InstanceCount, error) {
	rows, err := t.q.RuleInstanceCounts(ctx, dbgen.RuleInstanceCountsParams{OrgID: pgUUID(t.org), RuleIds: pgUUIDs(rules)})
	if err != nil {
		return nil, fmt.Errorf("store: rule instance counts: %w", err)
	}
	out := make([]InstanceCount, 0, len(rows))
	for _, r := range rows {
		out = append(out, InstanceCount{Rule: uuid.UUID(r.RuleID.Bytes), State: r.State, Flags: r.Flags, N: r.N, Stopped: dataStopped(r.Stopped, r.StoppedSince)})
	}
	return out, nil
}

// HistoryRow is an alert_transitions row of either kind as the overlay reads it.
type HistoryRow struct {
	At                      time.Time
	LabelsHash              [8]byte
	From                    *string
	To                      string
	FlagsBefore, FlagsAfter int16
}

func pgUUIDs(ids []uuid.UUID) []pgtype.UUID {
	out := make([]pgtype.UUID, len(ids))
	for i, id := range ids {
		out[i] = pgUUID(id)
	}
	return out
}

// RuleWindowRows reads, per rule, at most limit rows in [from, to), newest first.
func (t *OrgTx) RuleWindowRows(ctx context.Context, rules []uuid.UUID, from, to time.Time, limit int) (map[uuid.UUID][]HistoryRow, error) {
	rows, err := t.q.RuleWindowRows(ctx, dbgen.RuleWindowRowsParams{OrgID: pgUUID(t.org), RuleIds: pgUUIDs(rules), FromAt: ts(from),
		ToAt: ts(to), Lim: limit32(limit)})
	if err != nil {
		return nil, fmt.Errorf("store: rule window rows: %w", err)
	}
	out := make(map[uuid.UUID][]HistoryRow, len(rules))
	for _, r := range rows {
		id := uuid.UUID(r.RuleID.Bytes)
		out[id] = append(out[id], HistoryRow{At: r.At.Time.UTC(), LabelsHash: hash8(r.LabelsHash), From: textPtr(r.FromState), To: r.ToState,
			FlagsBefore: r.FlagsBefore, FlagsAfter: r.FlagsAfter})
	}
	return out, nil
}

// RuleBoundaryRows reads, per rule, at most limit rows at to or later, oldest first.
func (t *OrgTx) RuleBoundaryRows(ctx context.Context, rules []uuid.UUID, to time.Time, limit int) (map[uuid.UUID][]HistoryRow, error) {
	rows, err := t.q.RuleBoundaryRows(ctx, dbgen.RuleBoundaryRowsParams{OrgID: pgUUID(t.org), RuleIds: pgUUIDs(rules), ToAt: ts(to),
		Lim: limit32(limit)})
	if err != nil {
		return nil, fmt.Errorf("store: rule boundary rows: %w", err)
	}
	out := make(map[uuid.UUID][]HistoryRow, len(rules))
	for _, r := range rows {
		id := uuid.UUID(r.RuleID.Bytes)
		out[id] = append(out[id], HistoryRow{At: r.At.Time.UTC(), LabelsHash: hash8(r.LabelsHash), From: textPtr(r.FromState), To: r.ToState,
			FlagsBefore: r.FlagsBefore, FlagsAfter: r.FlagsAfter})
	}
	return out, nil
}

// LiveInstance is a live alert_instances row as the overlay reads it.
type LiveInstance struct {
	LabelsHash   [8]byte
	State        string
	Flags        int16
	HistorySince time.Time
	Placeholder  bool
}

// RuleLiveInstances reads the given rules' live instances, by rule.
func (t *OrgTx) RuleLiveInstances(ctx context.Context, rules []uuid.UUID) (map[uuid.UUID][]LiveInstance, error) {
	rows, err := t.q.RuleLiveInstances(ctx, dbgen.RuleLiveInstancesParams{OrgID: pgUUID(t.org), RuleIds: pgUUIDs(rules)})
	if err != nil {
		return nil, fmt.Errorf("store: rule live instances: %w", err)
	}
	out := make(map[uuid.UUID][]LiveInstance, len(rules))
	for _, r := range rows {
		id := uuid.UUID(r.RuleID.Bytes)
		out[id] = append(out[id], LiveInstance{LabelsHash: hash8(r.LabelsHash), State: r.State, Flags: r.Flags,
			HistorySince: r.HistorySince.Time.UTC(), Placeholder: r.IsPlaceholder})
	}
	return out, nil
}

// HistoryFloor is the transaction's alert history floor (nil: none).
func (t *OrgTx) HistoryFloor(ctx context.Context) (*time.Time, error) {
	f, err := t.q.HistoryFloor(ctx)
	if err != nil {
		return nil, fmt.Errorf("store: history floor: %w", err)
	}
	return tsPtr(f), nil
}
