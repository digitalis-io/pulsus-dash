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

// The statements of silences (ALR-077, ALR-078, ADR-0098, T11 §4.6). What the values mean is
// internal/alerting/silences'.

// SilenceWindow is one window of a silence, from Start until before End. PlannedEnd is set only on one that was ended by
// hand, by EndedBy: the end that it would have had.
type SilenceWindow struct {
	Start, End time.Time
	PlannedEnd *time.Time
	EndedBy    core.Actor
}

// SilenceRow is a stored silence without its windows. LastEnd is the end of its last window. EndedAt is set when the whole of it was
// ended by hand.
type SilenceRow struct {
	ID                            uuid.UUID
	UID                           string
	Etag                          int64
	Scope, Schedule               []byte
	AlertKeys                     [][]byte // rule id ‖ labels hash
	Reason                        string
	LastEnd                       time.Time
	CreatedAt, UpdatedAt          time.Time
	CreatedBy, UpdatedBy, EndedBy core.Actor
	EndedAt                       *time.Time
}

// ActiveSilence is a silence with a window now, which ends at End. Since is when that window began, or the last change of the silence after that.
type ActiveSilence struct {
	ID              uuid.UUID
	UID             string
	Etag            int64
	Scope, Schedule []byte
	AlertKeys       [][]byte
	Reason          string
	By              core.Actor
	End, Since      time.Time
}

// RulePlace is where a rule is: the path of its folder ("/" the root) and the live boards it is linked to.
type RulePlace struct {
	Path   string
	Boards []string
}

// LockSilences takes the lock of a save of the organisation's silences and returns the time by which it counts, the
// database's. It waits for the deadlines that are being decided; the caller bounds that wait (SetLockTimeout).
func (t *OrgTx) LockSilences(ctx context.Context) (time.Time, error) {
	if err := t.q.LockSilences(ctx, pgUUID(t.org)); err != nil {
		return time.Time{}, fmt.Errorf("store: silences lock: %w", err)
	}
	return t.silenceClock(ctx)
}

// LockSilencesShared is LockSilences for a deadline: many at once, none beside a save.
func (t *OrgTx) LockSilencesShared(ctx context.Context) (time.Time, error) {
	if err := t.q.LockSilencesShared(ctx, pgUUID(t.org)); err != nil {
		return time.Time{}, fmt.Errorf("store: silences lock: %w", err)
	}
	return t.silenceClock(ctx)
}

func (t *OrgTx) silenceClock(ctx context.Context) (time.Time, error) {
	at, err := t.q.SilenceClock(ctx)
	if err != nil {
		return time.Time{}, fmt.Errorf("store: silence clock: %w", err)
	}
	return at.Time.UTC(), nil
}

// ActiveSilences are the silences with a window at now, by uid.
func (t *OrgTx) ActiveSilences(ctx context.Context, now time.Time) ([]ActiveSilence, error) {
	rows, err := t.q.ActiveSilences(ctx, dbgen.ActiveSilencesParams{OrgID: pgUUID(t.org), Now: stamp(now)})
	if err != nil {
		return nil, fmt.Errorf("store: active silences: %w", err)
	}
	out := make([]ActiveSilence, 0, len(rows))
	for _, r := range rows {
		out = append(out, ActiveSilence{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Etag: r.Etag, Scope: []byte(r.Scope), Schedule: []byte(r.Schedule),
			AlertKeys: r.AlertKeys, Reason: r.Reason, By: actorOf(r.CreatedByKind, r.CreatedBy), End: r.EndsAt.Time.UTC(), Since: r.Since.Time.UTC()})
	}
	return out, nil
}

// RulePlaces are the places of the rules, by rule id; a rule that is gone has none.
func (t *OrgTx) RulePlaces(ctx context.Context, rules []uuid.UUID) (map[uuid.UUID]RulePlace, error) {
	ids := make([]pgtype.UUID, 0, len(rules))
	for _, r := range rules {
		ids = append(ids, pgUUID(r))
	}
	rows, err := t.q.RuleScopeFacts(ctx, dbgen.RuleScopeFactsParams{OrgID: pgUUID(t.org), RuleIds: ids})
	if err != nil {
		return nil, fmt.Errorf("store: rule places: %w", err)
	}
	out := make(map[uuid.UUID]RulePlace, len(rows))
	for _, r := range rows {
		out[uuid.UUID(r.ID.Bytes)] = RulePlace{Path: r.Path, Boards: r.Boards}
	}
	return out, nil
}

func keysOrEmpty(keys [][]byte) [][]byte {
	if keys == nil {
		return [][]byte{}
	}
	return keys
}

// InsertSilence writes a new silence with its windows, made by r.CreatedBy at r.CreatedAt; false when the uid is taken.
func (t *OrgTx) InsertSilence(ctx context.Context, r SilenceRow, ws []SilenceWindow) (bool, error) {
	n, err := t.q.InsertSilence(ctx, dbgen.InsertSilenceParams{OrgID: pgUUID(t.org), ID: pgUUID(r.ID), Uid: r.UID, Scope: string(r.Scope),
		Schedule: string(r.Schedule), AlertKeys: keysOrEmpty(r.AlertKeys), Reason: r.Reason, LastEnd: stamp(r.LastEnd), At: stamp(r.CreatedAt),
		ByKind: string(r.CreatedBy.Kind), ByID: nullUUID(r.CreatedBy.ID)})
	if err != nil {
		return false, fmt.Errorf("store: insert silence: %w", err)
	}
	if n == 0 {
		return false, nil
	}
	return true, t.putWindows(ctx, r.ID, ws)
}

// SilenceForUpdate returns the silence, locked to COMMIT, or false when there is none.
func (t *OrgTx) SilenceForUpdate(ctx context.Context, uid string) (SilenceRow, bool, error) {
	r, err := t.q.SilenceForUpdate(ctx, dbgen.SilenceForUpdateParams{OrgID: pgUUID(t.org), Uid: uid})
	if errors.Is(err, pgx.ErrNoRows) {
		return SilenceRow{}, false, nil
	}
	if err != nil {
		return SilenceRow{}, false, fmt.Errorf("store: silence: %w", err)
	}
	return SilenceRow{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Etag: r.Etag, Scope: []byte(r.Scope), Schedule: []byte(r.Schedule), AlertKeys: r.AlertKeys,
		Reason: r.Reason, LastEnd: r.LastEnd.Time.UTC(), CreatedAt: r.CreatedAt.Time.UTC(), CreatedBy: actorOf(r.CreatedByKind, r.CreatedBy),
		UpdatedAt: r.UpdatedAt.Time.UTC(), UpdatedBy: actorOf(r.UpdatedByKind, r.UpdatedBy), EndedAt: stampPtr(r.EndedAt),
		EndedBy: actorOf(r.EndedByKind.String, r.EndedBy)}, true, nil
}

// SilenceWindows are the windows of the silence by their start.
func (t *OrgTx) SilenceWindows(ctx context.Context, id uuid.UUID) ([]SilenceWindow, error) {
	rows, err := t.q.SilenceWindows(ctx, dbgen.SilenceWindowsParams{OrgID: pgUUID(t.org), SilenceID: pgUUID(id)})
	if err != nil {
		return nil, fmt.Errorf("store: silence windows: %w", err)
	}
	out := make([]SilenceWindow, 0, len(rows))
	for _, r := range rows {
		w := SilenceWindow{Start: r.StartsAt.Time.UTC(), End: r.EndsAt.Time.UTC(), EndedBy: actorOf(r.EndedByKind.String, r.EndedBy)}
		if r.PlannedEnd.Valid {
			p := r.PlannedEnd.Time.UTC()
			w.PlannedEnd = &p
		}
		out = append(out, w)
	}
	return out, nil
}

// ErrSilenceChanged is an update of a silence that changed since it was read, or that was ended.
var ErrSilenceChanged = errors.New("store: the silence changed since it was read")

// UpdateSilence writes the silence as r.UpdatedBy changes it at r.UpdatedAt, over the version r.Etag, and returns the new
// one. ended: the whole of it is ended. wake: the leader has to look at the groups that it mutes. ws are its windows; nil leaves
// them alone. A stored window that was ended by hand stays whatever ws says.
func (t *OrgTx) UpdateSilence(ctx context.Context, r SilenceRow, ended, wake bool, ws []SilenceWindow) (int64, error) {
	etag, err := t.q.UpdateSilence(ctx, dbgen.UpdateSilenceParams{OrgID: pgUUID(t.org), ID: pgUUID(r.ID), Etag: r.Etag, Scope: string(r.Scope),
		Schedule: string(r.Schedule), AlertKeys: keysOrEmpty(r.AlertKeys), Reason: r.Reason, LastEnd: stamp(r.LastEnd), At: stamp(r.UpdatedAt),
		ByKind: string(r.UpdatedBy.Kind), ByID: nullUUID(r.UpdatedBy.ID), Ended: ended, Wake: wake})
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrSilenceChanged
	}
	if err != nil {
		return 0, fmt.Errorf("store: update silence: %w", err)
	}
	if ws == nil {
		return etag, nil
	}
	starts := make([]time.Time, len(ws))
	for i, w := range ws {
		starts[i] = w.Start
	}
	if err := t.q.DropSilenceWindows(ctx, dbgen.DropSilenceWindowsParams{OrgID: pgUUID(t.org), SilenceID: pgUUID(r.ID), Keep: stamps(starts)}); err != nil {
		return 0, fmt.Errorf("store: drop silence windows: %w", err)
	}
	return etag, t.putWindows(ctx, r.ID, ws)
}

func (t *OrgTx) putWindows(ctx context.Context, id uuid.UUID, ws []SilenceWindow) error {
	p := dbgen.PutSilenceWindowsParams{OrgID: pgUUID(t.org), SilenceID: pgUUID(id)}
	for _, w := range ws {
		p.Starts, p.Ends, p.Planned = append(p.Starts, stamp(w.Start)), append(p.Ends, stamp(w.End)), append(p.Planned, nullStamp(w.PlannedEnd))
		p.ByKinds, p.ByIds = append(p.ByKinds, string(w.EndedBy.Kind)), append(p.ByIds, nullUUID(w.EndedBy.ID))
	}
	if err := t.q.PutSilenceWindows(ctx, p); err != nil {
		return fmt.Errorf("store: silence windows: %w", err)
	}
	return nil
}

// MutedCopy is what mutes a copy ("" nothing) and, for one that takes over from the alert's last copy, when that was told after a mute.
type MutedCopy struct {
	Key       [24]byte
	Start     time.Time
	By        string
	UnmutedAt *time.Time
}

// SetMutedBy records what mutes the copies of the group.
func (t *OrgTx) SetMutedBy(ctx context.Context, group [32]byte, rows []MutedCopy) error {
	if len(rows) == 0 {
		return nil
	}
	p := dbgen.SetMutedByParams{OrgID: pgUUID(t.org), GroupHash: group[:]}
	for i := range rows {
		p.AlertKeys, p.Starts, p.Vals = append(p.AlertKeys, rows[i].Key[:]), append(p.Starts, stamp(rows[i].Start)), append(p.Vals, rows[i].By)
		p.Unmuted = append(p.Unmuted, nullStamp(rows[i].UnmutedAt))
	}
	if err := t.q.SetMutedBy(ctx, p); err != nil {
		return fmt.Errorf("store: set muted by: %w", err)
	}
	return nil
}

// ToldAfterMute clears the marks of the copies, which a message of this transaction tells.
func (t *OrgTx) ToldAfterMute(ctx context.Context, group [32]byte, rows []MutedCopy) error {
	if len(rows) == 0 {
		return nil
	}
	p := dbgen.ToldAfterMuteParams{OrgID: pgUUID(t.org), GroupHash: group[:]}
	for i := range rows {
		p.AlertKeys, p.Starts = append(p.AlertKeys, rows[i].Key[:]), append(p.Starts, stamp(rows[i].Start))
	}
	if err := t.q.ToldAfterMute(ctx, p); err != nil {
		return fmt.Errorf("store: told after a mute: %w", err)
	}
	return nil
}

// Now is the transaction's time, which the jobs it enqueues and ToldAfterMute have.
func (t *OrgTx) Now(ctx context.Context) (time.Time, error) {
	at, err := t.q.TxNow(ctx)
	if err != nil {
		return time.Time{}, fmt.Errorf("store: transaction time: %w", err)
	}
	return at.Time.UTC(), nil
}

// CopyRef names a copy: its group and its episode.
type CopyRef struct {
	Group [32]byte
	Key   [24]byte
	Start time.Time
}

// OtherCopy is a copy in another group: Told whether a message of that group told it, CanTell whether the group has anybody to tell, Marked
// whether the copy has a mark, Due when the group is decided or looked at next. WaitingSince is since when the group's latest message waits
// its turn at an integration, in whatever form, so that what the group told isn't heard there yet; nil when it doesn't.
type OtherCopy struct {
	CopyRef
	Due                   time.Time
	Marked, Told, CanTell bool
	WaitingSince          *time.Time
}

// RunningMember is an episode and its identity as nflog names it, a JSON array of one member.
type RunningMember struct {
	Key    [24]byte
	Start  time.Time
	Member []byte
}

// CopiesElsewhere are the copies of ms outside group that run at w.
func (t *OrgTx) CopiesElsewhere(ctx context.Context, group [32]byte, ms []RunningMember, w time.Time) ([]OtherCopy, error) {
	if len(ms) == 0 {
		return nil, nil
	}
	p := dbgen.CopiesElsewhereParams{OrgID: pgUUID(t.org), GroupHash: group[:], W: stamp(w)}
	for i := range ms {
		p.AlertKeys, p.Starts, p.Members = append(p.AlertKeys, ms[i].Key[:]), append(p.Starts, stamp(ms[i].Start)), append(p.Members, string(ms[i].Member))
	}
	rows, err := t.q.CopiesElsewhere(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: copies elsewhere: %w", err)
	}
	out := make([]OtherCopy, len(rows))
	for i, r := range rows {
		copy(out[i].Group[:], r.GroupHash)
		copy(out[i].Key[:], r.AlertKey)
		out[i].Start, out[i].Due, out[i].Marked, out[i].Told, out[i].CanTell = r.StartsAt.Time.UTC(), r.Due.Time.UTC(), r.Marked, r.Told, r.CanTell
		out[i].WaitingSince = stampPtr(r.WaitingSince)
	}
	return out, nil
}

// MarkCopies marks the copies that have no mark yet.
func (t *OrgTx) MarkCopies(ctx context.Context, mark string, cs []CopyRef) error {
	if len(cs) == 0 {
		return nil
	}
	p := dbgen.MarkCopiesParams{OrgID: pgUUID(t.org), Mark: mark}
	for i := range cs {
		p.GroupHashes, p.AlertKeys, p.Starts = append(p.GroupHashes, cs[i].Group[:]), append(p.AlertKeys, cs[i].Key[:]), append(p.Starts, stamp(cs[i].Start))
	}
	if err := t.q.MarkCopies(ctx, p); err != nil {
		return fmt.Errorf("store: mark copies: %w", err)
	}
	return nil
}

// LookSoon makes the groups due for a look, but those that were never decided.
func (t *OrgTx) LookSoon(ctx context.Context, groups [][32]byte, testNow *time.Time) error {
	if len(groups) == 0 {
		return nil
	}
	p := dbgen.LookSoonParams{OrgID: pgUUID(t.org), TestNow: nullStamp(testNow)}
	for i := range groups {
		p.GroupHashes = append(p.GroupHashes, groups[i][:])
	}
	if err := t.q.LookSoon(ctx, p); err != nil {
		return fmt.Errorf("store: look soon: %w", err)
	}
	return nil
}

// WakeSilenced makes the groups that changed silences mute due for a look, and returns their number. testNow, in tests only, stands
// for the database's clock here and below; else it is nil.
func (t *OrgTx) WakeSilenced(ctx context.Context, testNow *time.Time) (int64, error) {
	n, err := t.q.WakeSilenced(ctx, dbgen.WakeSilencedParams{OrgID: pgUUID(t.org), TestNow: nullStamp(testNow)})
	if err != nil {
		return 0, fmt.Errorf("store: wake silenced: %w", err)
	}
	return n, nil
}

// LookState is whether a changed silence waits for WakeSilenced, and by how much the oldest due look is late (negative: none is due). due is
// the dispatcher's now: a group whose regular deadline is due by it needs no look.
func (t *OrgTx) LookState(ctx context.Context, due time.Time, testNow *time.Time) (wake bool, late time.Duration, err error) {
	r, err := t.q.LookState(ctx, dbgen.LookStateParams{OrgID: pgUUID(t.org), Due: stamp(due), TestNow: nullStamp(testNow)})
	if err != nil {
		return false, 0, fmt.Errorf("store: look state: %w", err)
	}
	return r.Wake, time.Duration(r.Late * float64(time.Second)), nil
}

// DueLooks are at most n groups to look at, the oldest first, except those in skip.
func (t *OrgTx) DueLooks(ctx context.Context, due time.Time, testNow *time.Time, n int, skip [][32]byte) ([][32]byte, error) {
	sk := make([][]byte, 0, len(skip))
	for i := range skip {
		sk = append(sk, skip[i][:])
	}
	rows, err := t.q.DueLooks(ctx, dbgen.DueLooksParams{OrgID: pgUUID(t.org), Due: stamp(due), TestNow: nullStamp(testNow), Skip: sk,
		N: int32(min(max(n, 0), 1<<20))}) // #nosec G115 -- bounded
	if err != nil {
		return nil, fmt.Errorf("store: due looks: %w", err)
	}
	out := make([][32]byte, len(rows))
	for i, r := range rows {
		copy(out[i][:], r)
	}
	return out, nil
}

// SetLook writes when the group is looked at next (nil: no more) and the silences that mute there.
func (t *OrgTx) SetLook(ctx context.Context, group [32]byte, at *time.Time, by []uuid.UUID) error {
	err := t.q.SetLook(ctx, dbgen.SetLookParams{OrgID: pgUUID(t.org), GroupHash: group[:], LookAt: nullStamp(at), MutedBy: uuidsOrNull(by)})
	if err != nil {
		return fmt.Errorf("store: set look: %w", err)
	}
	return nil
}

// NextEpisodes are the episodes that follow those that end at cs' starts without a break, in whatever group.
func (t *OrgTx) NextEpisodes(ctx context.Context, cs []CopyRef) ([]EpisodeRef, error) {
	if len(cs) == 0 {
		return nil, nil
	}
	p := dbgen.NextEpisodesParams{OrgID: pgUUID(t.org)}
	for i := range cs {
		p.AlertKeys, p.Ends = append(p.AlertKeys, cs[i].Key[:]), append(p.Ends, stamp(cs[i].Start))
	}
	rows, err := t.q.NextEpisodes(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: next episodes: %w", err)
	}
	out := make([]EpisodeRef, len(rows))
	for i, r := range rows {
		copy(out[i].Key[:], r.AlertKey)
		out[i].Start, out[i].State = r.StartsAt.Time.UTC(), r.State
	}
	return out, nil
}

// EpisodeRef names an alert's run in one state.
type EpisodeRef struct {
	Key   [24]byte
	State string
	Start time.Time
}

// OpenEpisode is a run that lasts, with its labels, a JSON object.
type OpenEpisode struct {
	EpisodeRef
	Labels []byte
}

// OpenEpisodes are the alerts that run, each once.
func (t *OrgTx) OpenEpisodes(ctx context.Context) ([]OpenEpisode, error) {
	rows, err := t.q.OpenEpisodes(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: open episodes: %w", err)
	}
	out := make([]OpenEpisode, len(rows))
	for i, r := range rows {
		copy(out[i].Key[:], r.AlertKey)
		out[i].Start, out[i].State, out[i].Labels = r.StartsAt.Time.UTC(), r.State, r.Labels
	}
	return out, nil
}

// SilenceMark says that the silence mutes the alert's run from From until To (zero: still). WindowEnd, of one that was read, is the end of the
// window that it began in; nil when that is gone.
type SilenceMark struct {
	EpisodeRef
	Silence   uuid.UUID
	From, To  time.Time
	WindowEnd *time.Time
}

// OpenMarks are the marks without an end.
func (t *OrgTx) OpenMarks(ctx context.Context) ([]SilenceMark, error) {
	rows, err := t.q.OpenMarks(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: open marks: %w", err)
	}
	out := make([]SilenceMark, len(rows))
	for i, r := range rows {
		copy(out[i].Key[:16], r.RuleID.Bytes[:])
		copy(out[i].Key[16:], r.LabelsHash)
		out[i].Start, out[i].State, out[i].Silence = r.StartsAt.Time.UTC(), r.State, uuid.UUID(r.SilenceID.Bytes)
		out[i].From, out[i].WindowEnd = r.MutedFrom.Time.UTC(), stampPtr(r.WindowEnd)
	}
	return out, nil
}

// CloseMarks ends the marks at To, or at the end of the alert's run if that was before. One that is left without any time in it is deleted.
func (t *OrgTx) CloseMarks(ctx context.Context, ms []SilenceMark) error {
	if len(ms) == 0 {
		return nil
	}
	p := dbgen.RunEndsParams{OrgID: pgUUID(t.org)}
	for i := range ms {
		m := &ms[i]
		p.AlertKeys, p.RuleIds, p.LabelsHashes = append(p.AlertKeys, m.Key[:]), append(p.RuleIds, pgUUID(uuid.UUID(m.Key[:16]))), append(p.LabelsHashes, m.Key[16:])
		p.Starts, p.States, p.Befores = append(p.Starts, stamp(m.Start)), append(p.States, m.State), append(p.Befores, stamp(m.To))
	}
	runs, err := t.q.RunEnds(ctx, p)
	if err != nil {
		return fmt.Errorf("store: ends of runs: %w", err)
	}
	ends := make(map[int64]pgtype.Timestamptz, len(runs))
	for _, r := range runs {
		ends[r.N] = r.EndsAt
	}
	var closed []dbgen.CloseMarkParams
	var empty []dbgen.DropMarkParams
	for i := range ms {
		m := &ms[i]
		to := m.To
		if e := ends[int64(i)+1]; e.Valid && e.Time.Before(to) {
			to = e.Time
		}
		k := dbgen.DropMarkParams{OrgID: pgUUID(t.org), RuleID: pgUUID(uuid.UUID(m.Key[:16])), LabelsHash: m.Key[16:], SilenceID: pgUUID(m.Silence),
			StartsAt: stamp(m.Start), State: m.State, MutedFrom: stamp(m.From)}
		if !to.After(m.From) {
			empty = append(empty, k)
			continue
		}
		closed = append(closed, dbgen.CloseMarkParams{MutedTo: stamp(to), OrgID: k.OrgID, RuleID: k.RuleID, LabelsHash: k.LabelsHash, SilenceID: k.SilenceID,
			StartsAt: k.StartsAt, State: k.State, MutedFrom: k.MutedFrom})
	}
	var first error
	keep := func(_ int, err error) {
		if err != nil && first == nil {
			first = err
		}
	}
	if len(closed) > 0 {
		t.q.CloseMark(ctx, closed).Exec(keep)
	}
	if len(empty) > 0 && first == nil {
		t.q.DropMark(ctx, empty).Exec(keep)
	}
	if first != nil {
		return fmt.Errorf("store: close marks: %w", first)
	}
	return nil
}

// OpenNewMarks writes marks that begin at From and have no end yet.
func (t *OrgTx) OpenNewMarks(ctx context.Context, ms []SilenceMark) error {
	if len(ms) == 0 {
		return nil
	}
	p := dbgen.OpenNewMarksParams{OrgID: pgUUID(t.org)}
	for i := range ms {
		m := &ms[i]
		p.RuleIds, p.LabelsHashes = append(p.RuleIds, pgUUID(uuid.UUID(m.Key[:16]))), append(p.LabelsHashes, m.Key[16:])
		p.Starts, p.States, p.SilenceIds = append(p.Starts, stamp(m.Start)), append(p.States, m.State), append(p.SilenceIds, pgUUID(m.Silence))
		p.Froms = append(p.Froms, stamp(m.From))
	}
	if err := t.q.OpenNewMarks(ctx, p); err != nil {
		return fmt.Errorf("store: open marks: %w", err)
	}
	return nil
}

// PruneSilences deletes at most nm marks, and at most ns silences with their windows, that are older than the organisation's alert history.
// A silence stays as long as it has a window ahead or a mark.
func (t *OrgTx) PruneSilences(ctx context.Context, nm, ns int) (marks, silences int64, err error) {
	lim := func(n int) int32 { return int32(min(max(n, 0), 1<<20)) } // #nosec G115 -- bounded
	if marks, err = t.q.PruneMarks(ctx, dbgen.PruneMarksParams{OrgID: pgUUID(t.org), N: lim(nm)}); err != nil {
		return 0, 0, fmt.Errorf("store: prune silence marks: %w", err)
	}
	if silences, err = t.q.PruneSilences(ctx, dbgen.PruneSilencesParams{OrgID: pgUUID(t.org), N: lim(ns)}); err != nil {
		return 0, 0, fmt.Errorf("store: prune silences: %w", err)
	}
	return marks, silences, nil
}

// uuidsOrNull is ids, NULL for none.
func uuidsOrNull(ids []uuid.UUID) []pgtype.UUID {
	if len(ids) == 0 {
		return nil
	}
	return pgUUIDs(ids)
}
