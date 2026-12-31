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

// The reads of the silence API (ALR-077): the silences for people, and what a silence would cover.

// SilenceItem is a silence as the API reads it. Window is the one in progress, else the next; nil when it is over.
type SilenceItem struct {
	SilenceRow
	Window *SilenceWindow
}

// SilenceFilter selects a batch of silences at Now: those that are over (Ended) or the others, after the position AfterEnd and AfterUID,
// at most Limit. With UID it is that silence alone.
type SilenceFilter struct {
	Now      time.Time
	UID      string
	Ended    bool
	AfterEnd time.Time
	AfterUID string
	Limit    int
}

// SilenceClock is the time by which silences begin and end, the database's. It takes no lock: a save counts by that of LockSilences.
func (t *OrgTx) SilenceClock(ctx context.Context) (time.Time, error) { return t.silenceClock(ctx) }

// Silences are the silences of the filter: those that aren't over by the end of their last window, the soonest first, the others the last to
// end first.
func (t *OrgTx) Silences(ctx context.Context, f SilenceFilter) ([]SilenceItem, error) {
	rows, err := t.q.SilencesPage(ctx, dbgen.SilencesPageParams{OrgID: pgUUID(t.org), Now: stamp(f.Now), Uid: f.UID, Ended: f.Ended, AfterUid: f.AfterUID,
		AfterEnd: stamp(f.AfterEnd), N: int32(min(max(f.Limit, 1), 1000))}) // #nosec G115 -- bounded
	if err != nil {
		return nil, fmt.Errorf("store: silences: %w", err)
	}
	out := make([]SilenceItem, 0, len(rows))
	for _, r := range rows {
		s := SilenceItem{SilenceRow: SilenceRow{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Etag: r.Etag, Scope: []byte(r.Scope), Schedule: []byte(r.Schedule),
			AlertKeys: r.AlertKeys, Reason: r.Reason, LastEnd: r.LastEnd.Time.UTC(), CreatedAt: r.CreatedAt.Time.UTC(), CreatedBy: actorOf(r.CreatedByKind, r.CreatedBy),
			UpdatedAt: r.UpdatedAt.Time.UTC(), UpdatedBy: actorOf(r.UpdatedByKind, r.UpdatedBy), EndedAt: stampPtr(r.EndedAt), EndedBy: actorOf(r.EndedByKind.String, r.EndedBy)}}
		if r.StartsAt.Valid {
			s.Window = &SilenceWindow{Start: r.StartsAt.Time.UTC(), End: r.EndsAt.Time.UTC()}
		}
		out = append(out, s)
	}
	return out, nil
}

// CountOpenSilences is how many silences aren't over at now.
func (t *OrgTx) CountOpenSilences(ctx context.Context, now time.Time) (int64, error) {
	n, err := t.q.CountOpenSilences(ctx, dbgen.CountOpenSilencesParams{OrgID: pgUUID(t.org), Now: stamp(now)})
	if err != nil {
		return 0, fmt.Errorf("store: count silences: %w", err)
	}
	return n, nil
}

// SilenceRule is a live rule as a silence sees it: Labels are those of its head, a JSON object.
type SilenceRule struct {
	ID                              uuid.UUID
	UID, Title, Severity, OwnerTeam string
	Labels                          []byte
	Paused, Notify                  bool
}

// SilenceRules are the live rules by uid.
func (t *OrgTx) SilenceRules(ctx context.Context) ([]SilenceRule, error) {
	rows, err := t.q.SilenceRules(ctx, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: silence rules: %w", err)
	}
	out := make([]SilenceRule, 0, len(rows))
	for _, r := range rows {
		out = append(out, SilenceRule{ID: uuid.UUID(r.ID.Bytes), UID: r.Uid, Title: r.Title, Severity: r.Severity, OwnerTeam: r.OwnerTeam, Labels: []byte(r.Labels),
			Paused: r.Paused, Notify: r.Notify})
	}
	return out, nil
}

// SilenceAlert is an instance of a live rule: Labels are the stored ones, a JSON object. Placeholder is one that stands for a rule without a
// series, so its labels are the rule's alone.
type SilenceAlert struct {
	core.InstanceKey
	State       string
	Since       time.Time
	Labels      []byte
	Placeholder bool
}

// SilenceAlerts are the instances of the live rules that are in one of the states (none given: in any), of the one rule unless that is nil.
func (t *OrgTx) SilenceAlerts(ctx context.Context, rule *uuid.UUID, states ...string) ([]SilenceAlert, error) {
	p := dbgen.SilenceAlertsParams{OrgID: pgUUID(t.org), States: append([]string{}, states...)}
	if rule != nil {
		p.RuleID = pgUUID(*rule)
	}
	rows, err := t.q.SilenceAlerts(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: silence alerts: %w", err)
	}
	out := make([]SilenceAlert, 0, len(rows))
	for _, r := range rows {
		out = append(out, SilenceAlert{InstanceKey: core.InstanceKey{Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash)}, State: r.State,
			Since: r.StateSince.Time.UTC(), Labels: []byte(r.Labels), Placeholder: r.IsPlaceholder})
	}
	return out, nil
}

// SilencedLabels are the stored labels of the alerts that are there.
func (t *OrgTx) SilencedLabels(ctx context.Context, keys []core.InstanceKey) (map[core.InstanceKey][]byte, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	p := dbgen.SilencedLabelsParams{OrgID: pgUUID(t.org), RuleIds: make([]pgtype.UUID, len(keys)), LabelsHashes: make([][]byte, len(keys))}
	for i := range keys {
		p.RuleIds[i], p.LabelsHashes[i] = pgUUID(keys[i].Rule), keys[i].LabelsHash[:]
	}
	rows, err := t.q.SilencedLabels(ctx, p)
	if err != nil {
		return nil, fmt.Errorf("store: silenced labels: %w", err)
	}
	out := make(map[core.InstanceKey][]byte, len(rows))
	for _, r := range rows {
		out[core.InstanceKey{Rule: uuid.UUID(r.RuleID.Bytes), LabelsHash: hash8(r.LabelsHash)}] = []byte(r.Labels)
	}
	return out, nil
}

// SharedPlaces are the titles of those of the folders and boards that are live and in Shared, by uid.
func (t *OrgTx) SharedPlaces(ctx context.Context, folders, boards []string) (fs, bs map[string]string, err error) {
	fs, bs = map[string]string{}, map[string]string{}
	if len(folders)+len(boards) == 0 {
		return fs, bs, nil
	}
	rows, err := t.q.SharedPlaces(ctx, dbgen.SharedPlacesParams{OrgID: pgUUID(t.org), Folders: append([]string{}, folders...), Boards: append([]string{}, boards...)})
	if err != nil {
		return nil, nil, fmt.Errorf("store: shared places: %w", err)
	}
	for _, r := range rows {
		if r.Kind == "folder" {
			fs[r.Uid] = r.Title
		} else {
			bs[r.Uid] = r.Title
		}
	}
	return fs, bs, nil
}

// MessagesOnTheirWay is how many notifications are decided but not finished that name one of the alerts, given as rule id ‖ labels hash in hex.
func (t *OrgTx) MessagesOnTheirWay(ctx context.Context, keys []string) (int64, error) {
	if len(keys) == 0 {
		return 0, nil
	}
	n, err := t.q.MessagesOnTheirWay(ctx, dbgen.MessagesOnTheirWayParams{OrgID: pgUUID(t.org), Keys: keys})
	if err != nil {
		return 0, fmt.Errorf("store: messages on their way: %w", err)
	}
	return n, nil
}
