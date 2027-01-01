package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The alert rule store's statements (#524 Part A, T11 §4.6): every one runs in the caller's
// organisation-bound transaction.

// listRulesMax bounds ListRules's limit (the gateway allows 1 to 200); one more row is read.
const listRulesMax = 200

// RuleHead is a rule's head row joined with its head version.
type RuleHead struct {
	ID                           uuid.UUID
	UID, Title, Kind             string
	Version, ETag, SchemaVersion int64
	Spec, ContentHash            []byte
	UpdatedAt                    time.Time
	Author                       core.Actor
	Links                        int64
	Paused                       bool
	// ManagedBy is the rule's managing source ("" when none, T11-019) and Folder its folder's uid
	// (#672).
	ManagedBy, Folder string
	// LastEvalAt is the rule's last evaluation (nil before the first) and LastEvalStatus what it found.
	LastEvalAt     *time.Time
	LastEvalStatus string
	Stopped        *core.DataStopped
}

// NewRuleVersion is one immutable rule version, written with Source ("" is 'ui'; an import
// writes 'import', #682).
type NewRuleVersion struct {
	RuleID                 uuid.UUID
	Version, SchemaVersion int64
	Spec, ContentHash      []byte
	Author                 core.Actor
	Source                 string
}

// RuleLinkRow is one link row as a save writes it, with the state the save computed against the
// board head (#579): Drift, Reason, PanelHash and Checked as LinkStateRow's.
type RuleLinkRow struct {
	BoardUID, PanelID    string
	Refs                 []string
	Origin               bool
	SourceBoardVersion   int64
	SourceHash, RuleHash []byte
	State                core.LinkState
	Drift, Reason        string
	PanelHash            []byte
	Checked              *CheckedHead
	Gone                 bool      // StoredLink.Gone
	GoneFor              uuid.UUID // GoneLink.For
}

// InsertRule inserts a rule head at version 1 and ETag 1, paused or not (#682). It returns false,
// writing nothing, when the uid is taken in the organisation.
func (t *OrgTx) InsertRule(ctx context.Context, id uuid.UUID, uid string, folder, ownerSA uuid.UUID, title, kind string, shard int16,
	paused bool) (bool, error) {
	_, err := t.q.InsertRule(ctx, dbgen.InsertRuleParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Uid: uid, FolderID: pgUUID(folder),
		OwnerSaID: pgUUID(ownerSA), Title: title, Kind: kind, Shard: shard, Paused: paused})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("store: insert rule: %w", err)
	}
	return true, nil
}

// InsertRuleVersion appends an immutable rule version (T11-006).
func (t *OrgTx) InsertRuleVersion(ctx context.Context, v NewRuleVersion) error {
	err := t.q.InsertRuleVersion(ctx, dbgen.InsertRuleVersionParams{OrgID: pgUUID(t.org), RuleID: pgUUID(v.RuleID), Version: v.Version,
		Spec: v.Spec, SchemaVersion: v.SchemaVersion, ContentHash: v.ContentHash, AuthorKind: string(v.Author.Kind),
		AuthorID: nullUUID(v.Author.ID), AuthorName: v.Author.AuthorName(), Source: sourceBy(v.Source, v.Author)})
	if err != nil {
		return fmt.Errorf("store: insert rule version: %w", err)
	}
	return nil
}

// LockedRule is a live rule's head row as LockRule locked it: its id, its ETag and its managed_by
// ("" when the rule is not managed from a source, T11-019).
type LockedRule struct {
	ID        uuid.UUID
	ETag      int64
	ManagedBy string
}

// LockRule locks a live rule's head row (FOR UPDATE) and returns it, or core.ErrNotFound.
func (t *OrgTx) LockRule(ctx context.Context, uid string) (LockedRule, error) {
	r, err := t.q.LockRule(ctx, dbgen.LockRuleParams{OrgID: pgUUID(t.org), Uid: uid})
	if err != nil {
		return LockedRule{}, notFound("lock rule", err)
	}
	return LockedRule{ID: uuid.UUID(r.ID.Bytes), ETag: r.Etag, ManagedBy: r.ManagedBy}, nil
}

// RuleAuthzRef reads a rule by uid, deleted or not, with its head spec's owner team (#530 §3.3),
// or core.ErrNotFound.
func (t *OrgTx) RuleAuthzRef(ctx context.Context, uid string) (core.RuleAuthzRef, error) {
	r, err := t.q.RuleAuthzRefByUID(ctx, dbgen.RuleAuthzRefByUIDParams{OrgID: pgUUID(t.org), Uid: uid})
	if err != nil {
		return core.RuleAuthzRef{}, notFound("rule authz ref", err)
	}
	return core.RuleAuthzRef{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, OwnerTeam: r.OwnerTeam, Deleted: r.Deleted}, nil
}

// errRuleSet is a RuleSet whose ids and owner teams differ in length.
var errRuleSet = errors.New("store: readable rule set: ids and owner teams differ in length")

// readSet is the read_all, read_ids and read_teams arguments of a readable-rule predicate
// (T11-024): each id pinned to the owner team it was authorised with (#530).
func readSet(s core.RuleSet) (bool, []pgtype.UUID, []string, error) {
	if len(s.IDs) != len(s.OwnerTeams) {
		return false, nil, nil, errRuleSet
	}
	ids := make([]pgtype.UUID, 0, len(s.IDs))
	for _, id := range s.IDs {
		ids = append(ids, pgUUID(id))
	}
	return s.All, ids, append([]string{}, s.OwnerTeams...), nil
}

// RuleID returns a live rule's id, or core.ErrNotFound.
func (t *OrgTx) RuleID(ctx context.Context, uid string) (uuid.UUID, error) {
	id, err := t.q.RuleIDByUID(ctx, dbgen.RuleIDByUIDParams{OrgID: pgUUID(t.org), Uid: uid})
	if err != nil {
		return uuid.UUID{}, notFound("rule id", err)
	}
	return uuid.UUID(id.Bytes), nil
}

// RuleHead reads a live rule's head with its head version and link count, or core.ErrNotFound.
func (t *OrgTx) RuleHead(ctx context.Context, uid string) (RuleHead, error) {
	r, err := t.q.GetRuleHead(ctx, dbgen.GetRuleHeadParams{OrgID: pgUUID(t.org), Uid: uid})
	if err != nil {
		return RuleHead{}, notFound("rule head", err)
	}
	return RuleHead{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Title: r.Title, Kind: r.Kind, Version: r.HeadVersion, ETag: r.Etag,
		SchemaVersion: r.SchemaVersion, Spec: r.Spec, ContentHash: r.ContentHash, UpdatedAt: r.CreatedAt.Time,
		Author: namedActor(r.AuthorKind, r.AuthorID, r.AuthorName), Links: r.Links, Paused: r.Paused, ManagedBy: r.ManagedBy,
		Folder: r.FolderUid, LastEvalAt: stampPtr(r.LastEvalAt), LastEvalStatus: r.LastEvalStatus, Stopped: dataStopped(r.Stopped, r.StoppedSince)}, nil
}

// dataStopped is a statement's count of the alerts whose data stopped, and the first time in ms.
func dataStopped(n, since int64) *core.DataStopped {
	if n == 0 {
		return nil
	}
	return &core.DataStopped{Count: n, Since: time.UnixMilli(since).UTC()}
}

// OpenOutside is, by rule, what those of the given rules have open at a contact point for alerts that nobody saw fine.
func (t *OrgTx) OpenOutside(ctx context.Context, rules []uuid.UUID) (map[uuid.UUID]*core.OpenOutside, error) {
	rows, err := t.q.OpenOutside(ctx, dbgen.OpenOutsideParams{OrgID: pgUUID(t.org), RuleIds: pgUUIDs(rules)})
	if err != nil {
		return nil, fmt.Errorf("store: open outside: %w", err)
	}
	out := make(map[uuid.UUID]*core.OpenOutside, len(rows))
	for _, r := range rows {
		out[uuid.UUID(r.RuleID.Bytes)] = &core.OpenOutside{Count: r.N, Since: tsPtr(r.Since), At: r.Kinds}
	}
	return out, nil
}

// namedActor is a version's author with its stored name (#530 §3.7; NULL is "").
func namedActor(kind string, id pgtype.UUID, name pgtype.Text) core.Actor {
	a := actorOf(kind, id)
	a.Name = name.String
	return a
}

// MoveRuleHead points the rule at version, sets its title and kind, and increments its ETag.
func (t *OrgTx) MoveRuleHead(ctx context.Context, id uuid.UUID, version int64, title, kind string) error {
	if err := t.q.MoveRuleHead(ctx, dbgen.MoveRuleHeadParams{OrgID: pgUUID(t.org), ID: pgUUID(id), HeadVersion: version, Title: title, Kind: kind}); err != nil {
		return fmt.Errorf("store: move rule head: %w", err)
	}
	return nil
}

// RulePausedForMark reads a live rule's pause flag under FOR KEY SHARE (#616): held until the
// transaction ends, it serialises with SetPaused's FOR UPDATE. A deleted or missing rule is false.
func (t *OrgTx) RulePausedForMark(ctx context.Context, id uuid.UUID) (bool, error) {
	rows, err := t.q.RulePausedForMark(ctx, dbgen.RulePausedForMarkParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if err != nil {
		return false, fmt.Errorf("store: rule paused for mark: %w", err)
	}
	return len(rows) > 0 && rows[0], nil
}

// SetRulePaused sets the rule's pause flag and increments its ETag; no version is written (#616).
func (t *OrgTx) SetRulePaused(ctx context.Context, id uuid.UUID, paused bool) error {
	if err := t.q.SetRulePaused(ctx, dbgen.SetRulePausedParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Paused: paused}); err != nil {
		return fmt.Errorf("store: set rule paused: %w", err)
	}
	return nil
}

// OpenPauseSpan opens the rule's pause span at now() (#616).
func (t *OrgTx) OpenPauseSpan(ctx context.Context, rule uuid.UUID) error {
	id, err := core.NewID()
	if err != nil {
		return fmt.Errorf("store: pause span id: %w", err)
	}
	if err := t.q.OpenPauseSpan(ctx, dbgen.OpenPauseSpanParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), SpanID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: open pause span: %w", err)
	}
	return nil
}

// ClosePauseSpan records the resume on the rule's open pause span (#616).
func (t *OrgTx) ClosePauseSpan(ctx context.Context, rule uuid.UUID) error {
	if err := t.q.ClosePauseSpan(ctx, dbgen.ClosePauseSpanParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule)}); err != nil {
		return fmt.Errorf("store: close pause span: %w", err)
	}
	return nil
}

// WakeHeldJobs makes the rule's notification jobs held for its pause (last_error held) due now,
// digest jobs among them (#633), and, when there are any, notifies dash_delivery_jobs at commit
// (#616); it returns how many.
func (t *OrgTx) WakeHeldJobs(ctx context.Context, rule uuid.UUID, held string) (int64, error) {
	n, err := t.q.WakeHeldJobs(ctx, dbgen.WakeHeldJobsParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), Held: held})
	if err != nil {
		return 0, fmt.Errorf("store: wake held jobs: %w", err)
	}
	// The held digest jobs carrying the rule among their members' pause rules (#633 §4.7).
	nd, err := t.q.WakeHeldDigestJobs(ctx, dbgen.WakeHeldDigestJobsParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), Held: held})
	if err != nil {
		return 0, fmt.Errorf("store: wake held digest jobs: %w", err)
	}
	n += nd
	// The held gated rows carrying the rule (#703): their gate_due_at now.
	ng, err := t.q.WakeHeldGatedJobs(ctx, dbgen.WakeHeldGatedJobsParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), Held: held})
	if err != nil {
		return 0, fmt.Errorf("store: wake held gated jobs: %w", err)
	}
	n += ng
	if n > 0 {
		// The delivery workers' wake-up, delivered at commit (as an enqueue sends it): an idle
		// worker claims the woken jobs at once, not at its next poll.
		if err := t.q.NotifyDeliveryJobs(ctx); err != nil {
			return 0, fmt.Errorf("store: notify delivery jobs: %w", err)
		}
	}
	return n, nil
}

// EndPauseSpans ends the rule's unsettled pause spans at now(), its deletion (#616).
func (t *OrgTx) EndPauseSpans(ctx context.Context, rule uuid.UUID) error {
	if err := t.q.EndPauseSpans(ctx, dbgen.EndPauseSpansParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule)}); err != nil {
		return fmt.Errorf("store: end pause spans: %w", err)
	}
	return nil
}

// SoftDeleteRule marks the rule deleted and increments its ETag; its versions are kept.
func (t *OrgTx) SoftDeleteRule(ctx context.Context, id uuid.UUID) error {
	if err := t.q.SoftDeleteRule(ctx, dbgen.SoftDeleteRuleParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: delete rule: %w", err)
	}
	return nil
}

// ReplaceRuleLinks deletes the rule's link rows and inserts rows, each with its computed state.
func (t *OrgTx) ReplaceRuleLinks(ctx context.Context, rule uuid.UUID, rows []RuleLinkRow) error {
	if err := t.q.DeleteRuleLinks(ctx, dbgen.DeleteRuleLinksParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule)}); err != nil {
		return fmt.Errorf("store: delete rule links: %w", err)
	}
	for _, r := range rows {
		cv, cd := linkCheck(r.Checked)
		state := r.State
		if state == "" {
			state = core.LinkUnverified
		}
		err := t.q.InsertRuleLink(ctx, dbgen.InsertRuleLinkParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), BoardUid: r.BoardUID,
			PanelID: r.PanelID, Origin: r.Origin, SourceBoardVersion: r.SourceBoardVersion, SourceQueryHash: r.SourceHash,
			RuleQueryHash: r.RuleHash, Refs: tagsParam(r.Refs), State: string(state), Drift: r.Drift, Reason: r.Reason,
			PanelHash: r.PanelHash, Cv: cv, Cd: cd, Gone: r.Gone, GoneID: nullUUID(r.GoneFor)})
		if err != nil {
			return fmt.Errorf("store: insert rule link: %w", err)
		}
	}
	return nil
}

// RuleLinks returns the rule's stored link rows, by board then panel, each with the title of a
// live board of the organisation that has its uid (none for a missing board).
func (t *OrgTx) RuleLinks(ctx context.Context, rule uuid.UUID) ([]core.RuleLinkStatus, error) {
	rows, err := t.q.ListRuleLinks(ctx, dbgen.ListRuleLinksParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule)})
	if err != nil {
		return nil, fmt.Errorf("store: rule links: %w", err)
	}
	out := make([]core.RuleLinkStatus, 0, len(rows))
	for _, r := range rows {
		s := core.RuleLinkStatus{Board: r.BoardUid, Panel: r.PanelID, State: core.LinkState(r.LinkState),
			Drift: text(r.Drift), Reason: text(r.UnlinkedReason)}
		if r.BoardTitle.Valid {
			title := r.BoardTitle.String
			s.BoardTitle = &title
		}
		out = append(out, s)
	}
	return out, nil
}

// nonNil is s, or an empty slice for nil: a NULL array would empty the list (#529 §3.2).
func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// ListRules returns at most f.Limit (1…200) live rules of f.Readable matching f (with their state,
// #576, and link summary, #529), newest head first then uid, whether more matched, and the link
// facets over the readable rules matching every filter of f but Link, States and After.
func (t *OrgTx) ListRules(ctx context.Context, f core.RuleFilter) ([]core.RuleListItem, bool, core.RuleFacets, error) {
	limit := min(max(f.Limit, 1), listRulesMax)
	readAll, readIDs, readTeams, err := readSet(f.Readable)
	if err != nil {
		return nil, false, core.RuleFacets{}, err
	}
	kinds, sevs := nonNil(f.Kinds), nonNil(f.Severities)
	p := dbgen.ListRulesParams{OrgID: pgUUID(t.org), Q: f.Q, Board: f.Board, Team: f.Team, Folder: f.Folder, Kinds: kinds,
		Severities: sevs, Link: string(f.Link), States: nonNil(f.States), ReadAll: readAll, ReadIds: readIDs, ReadTeams: readTeams,
		Lim: int32(limit + 1)} //nolint:gosec // clamped to 2…201
	if f.After != nil {
		p.AfterAt = pgtype.Timestamptz{Time: f.After.At, Valid: true}
		p.AfterUid = f.After.UID
	}
	rows, err := t.q.ListRules(ctx, p)
	if err != nil {
		return nil, false, core.RuleFacets{}, fmt.Errorf("store: list rules: %w", err)
	}
	more := len(rows) > limit
	if more {
		rows = rows[:limit]
	}
	out := make([]core.RuleListItem, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.RuleListItem{Authz: core.RuleAuthzRef{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, OwnerTeam: r.OwnerTeam},
			RuleSummary: core.RuleSummary{UID: r.Uid, Title: r.Title, Kind: r.Kind, Severity: r.Severity,
				Version: r.HeadVersion, UpdatedAt: r.CreatedAt.Time, UpdatedBy: namedActor(r.AuthorKind, r.AuthorID, r.AuthorName), Links: r.Links, Paused: r.Paused},
			OwnerTeam: r.OwnerTeam, LinkSummary: core.RuleLinkSummary{Count: r.Links, Boards: r.Boards, Drifted: r.Drifted,
				Unlinked: r.Unlinked, Reason: r.Reason},
			State: r.State, Counts: map[string]int64{core.StatePending: r.Pending, core.StateFiring: r.Firing, core.StateResolved: r.Resolved,
				core.StateNoData: r.Nodata, core.StateError: r.Error, core.StatePaused: r.PausedInstances},
			LastEvalAt: tsPtr(r.LastEvalAt), LastEvalStatus: r.LastEvalStatus,
			Stopped: dataStopped(r.Stopped, r.StoppedSince), ManagedBy: r.ManagedBy, ETag: r.Etag})
	}
	fc, err := t.q.RuleFacets(ctx, dbgen.RuleFacetsParams{OrgID: pgUUID(t.org), Q: f.Q, Board: f.Board, Team: f.Team, Folder: f.Folder,
		Kinds: kinds, Severities: sevs, ReadAll: readAll, ReadIds: readIDs, ReadTeams: readTeams})
	if err != nil {
		return nil, false, core.RuleFacets{}, fmt.Errorf("store: rule facets: %w", err)
	}
	return out, more, core.RuleFacets{Linked: fc.Linked, Standalone: fc.Standalone, Unlinked: fc.Unlinked, Drifted: fc.Drifted}, nil
}

// ExportHead is a live rule's head as the export reads it (#672): its id, uid, folder uid and
// head spec at its schema version.
type ExportHead struct {
	ID            uuid.UUID
	UID, Folder   string
	Spec          []byte
	SchemaVersion int64
}

// ExportRuleHeads reads the live rules of ids with their folder uids and head specs, by uid in
// byte order (#672 §3.2); an id of a deleted or unknown rule is skipped.
func (t *OrgTx) ExportRuleHeads(ctx context.Context, ids []uuid.UUID) ([]ExportHead, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := t.q.ExportRuleHeads(ctx, dbgen.ExportRuleHeadsParams{OrgID: pgUUID(t.org), Ids: pgUUIDs(ids)})
	if err != nil {
		return nil, fmt.Errorf("store: export rule heads: %w", err)
	}
	out := make([]ExportHead, 0, len(rows))
	for _, r := range rows {
		out = append(out, ExportHead{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Folder: r.FolderUid, Spec: r.Spec, SchemaVersion: r.SchemaVersion})
	}
	return out, nil
}

// BoardLive reports whether a live board of the organisation has the uid (#529).
func (t *OrgTx) BoardLive(ctx context.Context, uid string) (bool, error) {
	ok, err := t.q.BoardLive(ctx, dbgen.BoardLiveParams{OrgID: pgUUID(t.org), Uid: uid})
	if err != nil {
		return false, fmt.Errorf("store: board live: %w", err)
	}
	return ok, nil
}

// errOptionField is an option field other than board, team or folder.
var errOptionField = errors.New("store: unknown rule option field")

// refsOf zips an option's first contributors (ids, uids and owner teams, by id).
func refsOf(ids []pgtype.UUID, uids, teams []string) []core.RuleAuthzRef {
	n := min(len(ids), len(uids), len(teams))
	out := make([]core.RuleAuthzRef, 0, n)
	for i := range n {
		out = append(out, core.RuleAuthzRef{ID: uuid.UUID(ids[i].Bytes), UID: uids[i], OwnerTeam: teams[i]})
	}
	return out
}

// RuleFilterOptions returns at most n options of q.Field over the readable live rules of
// q.Readable whose label or value contains q.Q, strictly after q.After, in keyset order (#529
// §3.3): a team {team, team, ""}; a folder {uid, title, uid}; a live board {uid, title,
// "‹folder title› · ‹uid›"}. Each carries its first three contributing rules by id.
func (t *OrgTx) RuleFilterOptions(ctx context.Context, q core.RuleOptionsQuery, n int) ([]core.RuleOption, error) {
	readAll, readIDs, readTeams, err := readSet(q.Readable)
	if err != nil {
		return nil, err
	}
	var afterSort, afterValue string
	if q.After != nil {
		afterSort, afterValue = q.After.Sort, q.After.Value
	}
	lim := int32(min(max(n, 1), core.RuleOptionsMax+1)) //nolint:gosec // clamped to 1…51
	var out []core.RuleOption
	switch q.Field {
	case core.RuleOptionTeam:
		rows, err := t.q.RuleTeamOptions(ctx, dbgen.RuleTeamOptionsParams{OrgID: pgUUID(t.org), ReadAll: readAll, ReadIds: readIDs,
			ReadTeams: readTeams, Q: q.Q, AfterValue: afterValue, Lim: lim})
		if err != nil {
			return nil, fmt.Errorf("store: rule team options: %w", err)
		}
		for _, r := range rows {
			out = append(out, core.RuleOption{Value: r.Value, Label: r.Value, Sort: r.Value, Refs: refsOf(r.RefIds, r.RefUids, r.RefTeams)})
		}
	case core.RuleOptionFolder:
		rows, err := t.q.RuleFolderOptions(ctx, dbgen.RuleFolderOptionsParams{OrgID: pgUUID(t.org), ReadAll: readAll, ReadIds: readIDs,
			ReadTeams: readTeams, Q: q.Q, AfterSort: afterSort, AfterValue: afterValue, Lim: lim})
		if err != nil {
			return nil, fmt.Errorf("store: rule folder options: %w", err)
		}
		for _, r := range rows {
			out = append(out, core.RuleOption{Value: r.Value, Label: r.Title, Detail: r.Value, Sort: r.Title,
				Refs: refsOf(r.RefIds, r.RefUids, r.RefTeams)})
		}
	case core.RuleOptionBoard:
		rows, err := t.q.RuleBoardOptions(ctx, dbgen.RuleBoardOptionsParams{OrgID: pgUUID(t.org), ReadAll: readAll, ReadIds: readIDs,
			ReadTeams: readTeams, Q: q.Q, AfterSort: afterSort, AfterValue: afterValue, Lim: lim})
		if err != nil {
			return nil, fmt.Errorf("store: rule board options: %w", err)
		}
		for _, r := range rows {
			out = append(out, core.RuleOption{Value: r.Value, Label: r.Title, Detail: r.FolderTitle + " · " + r.Value, Sort: r.Title,
				Refs: refsOf(r.RefIds, r.RefUids, r.RefTeams)})
		}
	default:
		return nil, errOptionField
	}
	return out, nil
}

// OptionContributors returns at most n readable live rules of q.Readable carrying the option value
// of q.Field (a board's also live), by id after afterID (#529 §3.3).
func (t *OrgTx) OptionContributors(ctx context.Context, q core.RuleOptionsQuery, value string, afterID uuid.UUID, n int) ([]core.RuleAuthzRef, error) {
	readAll, readIDs, readTeams, err := readSet(q.Readable)
	if err != nil {
		return nil, err
	}
	rows, err := t.q.OptionContributors(ctx, dbgen.OptionContributorsParams{OrgID: pgUUID(t.org), AfterID: pgUUID(afterID), ReadAll: readAll,
		ReadIds: readIDs, ReadTeams: readTeams, Field: string(q.Field), Value: value,
		Lim: int32(min(max(n, 1), listRulesMax))}) //nolint:gosec // clamped to 1…200
	if err != nil {
		return nil, fmt.Errorf("store: option contributors: %w", err)
	}
	out := make([]core.RuleAuthzRef, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.RuleAuthzRef{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, OwnerTeam: r.OwnerTeam})
	}
	return out, nil
}

// RuleVersions returns at most limit versions of the rule older than before (0: from the head),
// newest first.
func (t *OrgTx) RuleVersions(ctx context.Context, rule uuid.UUID, before int64, limit int) ([]core.RuleVersionInfo, error) {
	limit = min(max(limit, 1), listRulesMax)
	rows, err := t.q.ListRuleVersions(ctx, dbgen.ListRuleVersionsParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), Before: before,
		Lim: int32(limit)}) //nolint:gosec // clamped to 1…200
	if err != nil {
		return nil, fmt.Errorf("store: rule versions: %w", err)
	}
	out := make([]core.RuleVersionInfo, 0, len(rows))
	for _, r := range rows {
		out = append(out, core.RuleVersionInfo{Version: r.Version, CreatedAt: r.CreatedAt.Time, Author: namedActor(r.AuthorKind, r.AuthorID, r.AuthorName), Source: r.Source})
	}
	return out, nil
}

// RuleVersion returns version n of the rule, or core.ErrNotFound.
func (t *OrgTx) RuleVersion(ctx context.Context, rule uuid.UUID, n int64) (core.RuleVersion, error) {
	r, err := t.q.GetRuleVersion(ctx, dbgen.GetRuleVersionParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule), Version: n})
	if err != nil {
		return core.RuleVersion{}, notFound("rule version", err)
	}
	return core.RuleVersion{RuleVersionInfo: core.RuleVersionInfo{Version: r.Version, CreatedAt: r.CreatedAt.Time,
		Author: namedActor(r.AuthorKind, r.AuthorID, r.AuthorName), Source: r.Source}, SchemaVersion: r.SchemaVersion, Spec: r.Spec}, nil
}

// TenantBindingExists reports whether the organisation has a binding with this slug.
func (t *OrgTx) TenantBindingExists(ctx context.Context, slug string) (bool, error) {
	ok, err := t.q.TenantBindingExists(ctx, dbgen.TenantBindingExistsParams{OrgID: pgUUID(t.org), Slug: slug})
	if err != nil {
		return false, fmt.Errorf("store: tenant binding: %w", err)
	}
	return ok, nil
}

// NotifyRules sends "<org>:<rule id>" on dash_alerting_rules; Postgres delivers it at commit only
// (ADR-0073), and never after a rollback.
func (t *OrgTx) NotifyRules(ctx context.Context, rule uuid.UUID) error {
	if err := t.q.NotifyRules(ctx, dbgen.NotifyRulesParams{OrgID: pgUUID(t.org), RuleID: pgUUID(rule)}); err != nil {
		return fmt.Errorf("store: notify rules: %w", err)
	}
	return nil
}

// RuleKeyHolder is the live row of an Idempotency-Key (#629): the hash of the spec it was sent
// with and the 201 answer of the create that claimed it (the rule's uid, its ETag then and the
// body as sent).
type RuleKeyHolder struct {
	RequestHash []byte
	UID         string
	ETag        int64
	Response    []byte
}

// ClaimRuleIdempotencyKey claims key for the rule id about to be created with a spec of hash. It
// returns true when the key is now this create's (new, or its row had expired); false when a
// live row holds it, which RuleIdempotencyKey then reads. A concurrent claim of the same key
// waits for the other transaction to end.
func (t *OrgTx) ClaimRuleIdempotencyKey(ctx context.Context, key core.IdempotencyKey, hash []byte, id uuid.UUID) (bool, error) {
	_, err := t.q.ClaimRuleIdempotencyKey(ctx, dbgen.ClaimRuleIdempotencyKeyParams{OrgID: pgUUID(t.org), IdemKey: string(key),
		RequestHash: hash, RuleID: pgUUID(id)})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("store: claim rule idempotency key: %w", err)
	}
	return true, nil
}

// SetRuleIdempotencyResponse records the 201 answer of the create that claimed key, in its
// transaction.
func (t *OrgTx) SetRuleIdempotencyResponse(ctx context.Context, key core.IdempotencyKey, uid string, etag int64, body []byte) error {
	err := t.q.SetRuleIdempotencyResponse(ctx, dbgen.SetRuleIdempotencyResponseParams{OrgID: pgUUID(t.org), IdemKey: string(key),
		RuleUid: pgtype.Text{String: uid, Valid: true}, Etag: pgtype.Int8{Int64: etag, Valid: true}, Response: body})
	if err != nil {
		return fmt.Errorf("store: set rule idempotency response: %w", err)
	}
	return nil
}

// RuleIdempotencyKey reads the live row of key, or core.ErrNotFound (also for a row without its
// answer, which no committed create leaves).
func (t *OrgTx) RuleIdempotencyKey(ctx context.Context, key core.IdempotencyKey) (RuleKeyHolder, error) {
	r, err := t.q.GetRuleIdempotencyKey(ctx, dbgen.GetRuleIdempotencyKeyParams{OrgID: pgUUID(t.org), IdemKey: string(key)})
	if err != nil {
		return RuleKeyHolder{}, notFound("rule idempotency key", err)
	}
	if !r.RuleUid.Valid || !r.Etag.Valid || r.Response == nil {
		return RuleKeyHolder{}, core.ErrNotFound
	}
	return RuleKeyHolder{RequestHash: r.RequestHash, UID: r.RuleUid.String, ETag: r.Etag.Int64, Response: r.Response}, nil
}

// PruneRuleIdempotencyKeys deletes up to 100 of the organisation's expired keys and returns how
// many it deleted.
func (t *OrgTx) PruneRuleIdempotencyKeys(ctx context.Context) (int64, error) {
	n, err := t.q.PruneRuleIdempotencyKeys(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: prune rule idempotency keys: %w", err)
	}
	return n, nil
}

// LockIdempotencyKey takes the transaction's advisory lock on the organisation's key (#527 §3.2):
// every keyed create and batch takes it before it reads either key table, so a create and a
// batch with one key are serialised and the cross-table check cannot race.
func (t *OrgTx) LockIdempotencyKey(ctx context.Context, key core.IdempotencyKey) error {
	if err := t.q.LockIdempotencyKey(ctx, dbgen.LockIdempotencyKeyParams{OrgID: pgUUID(t.org), IdemKey: string(key)}); err != nil {
		return fmt.Errorf("store: lock idempotency key: %w", err)
	}
	return nil
}

// RuleIdempotencyKeyLive reports whether a single create holds key live, answered or not.
func (t *OrgTx) RuleIdempotencyKeyLive(ctx context.Context, key core.IdempotencyKey) (bool, error) {
	ok, err := t.q.RuleIdempotencyKeyLive(ctx, dbgen.RuleIdempotencyKeyLiveParams{OrgID: pgUUID(t.org), IdemKey: string(key)})
	if err != nil {
		return false, fmt.Errorf("store: rule idempotency key live: %w", err)
	}
	return ok, nil
}

// BatchIdempotencyKeyLive reports whether a batch holds key live, answered or not.
func (t *OrgTx) BatchIdempotencyKeyLive(ctx context.Context, key core.IdempotencyKey) (bool, error) {
	ok, err := t.q.BatchIdempotencyKeyLive(ctx, dbgen.BatchIdempotencyKeyLiveParams{OrgID: pgUUID(t.org), IdemKey: string(key)})
	if err != nil {
		return false, fmt.Errorf("store: batch idempotency key live: %w", err)
	}
	return ok, nil
}

// BatchKeyHolder is the live row of a batch's Idempotency-Key (#527): the hash of the specs it was
// sent with, the rules it made in request order and its 201 answer as sent.
type BatchKeyHolder struct {
	RequestHash []byte
	UIDs        []string
	Response    []byte
}

// ClaimBatchIdempotencyKey claims key for the batch about to be created with specs of hash. It
// returns true when the key is now this batch's (new, or its row had expired); false when a live
// row holds it, which BatchIdempotencyKey then reads.
func (t *OrgTx) ClaimBatchIdempotencyKey(ctx context.Context, key core.IdempotencyKey, hash []byte) (bool, error) {
	_, err := t.q.ClaimBatchIdempotencyKey(ctx, dbgen.ClaimBatchIdempotencyKeyParams{OrgID: pgUUID(t.org), IdemKey: string(key), RequestHash: hash})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("store: claim batch idempotency key: %w", err)
	}
	return true, nil
}

// SetBatchIdempotencyResponse records the 201 answer and the rules of the batch that claimed key,
// in its transaction.
func (t *OrgTx) SetBatchIdempotencyResponse(ctx context.Context, key core.IdempotencyKey, uids []string, body []byte) error {
	err := t.q.SetBatchIdempotencyResponse(ctx, dbgen.SetBatchIdempotencyResponseParams{OrgID: pgUUID(t.org), IdemKey: string(key),
		RuleUids: uids, Response: body})
	if err != nil {
		return fmt.Errorf("store: set batch idempotency response: %w", err)
	}
	return nil
}

// BatchIdempotencyKey reads the live row of a batch key, or core.ErrNotFound (also for a row
// without its answer, which no committed batch leaves).
func (t *OrgTx) BatchIdempotencyKey(ctx context.Context, key core.IdempotencyKey) (BatchKeyHolder, error) {
	r, err := t.q.GetBatchIdempotencyKey(ctx, dbgen.GetBatchIdempotencyKeyParams{OrgID: pgUUID(t.org), IdemKey: string(key)})
	if err != nil {
		return BatchKeyHolder{}, notFound("batch idempotency key", err)
	}
	if len(r.RuleUids) == 0 || r.Response == nil {
		return BatchKeyHolder{}, core.ErrNotFound
	}
	return BatchKeyHolder{RequestHash: r.RequestHash, UIDs: r.RuleUids, Response: r.Response}, nil
}

// PruneBatchIdempotencyKeys deletes up to 100 of the organisation's expired batch keys and returns
// how many it deleted.
func (t *OrgTx) PruneBatchIdempotencyKeys(ctx context.Context) (int64, error) {
	n, err := t.q.PruneBatchIdempotencyKeys(ctx, pgUUID(t.org))
	if err != nil {
		return 0, fmt.Errorf("store: prune batch idempotency keys: %w", err)
	}
	return n, nil
}
