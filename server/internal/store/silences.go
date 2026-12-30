package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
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

// ActiveSilence is a silence with a window now, which ends at End.
type ActiveSilence struct {
	ID              uuid.UUID
	UID             string
	Etag            int64
	Scope, Schedule []byte
	AlertKeys       [][]byte
	Reason          string
	By              core.Actor
	End             time.Time
}

// RulePlace is where a rule is: the path of its folder ("/" the root) and the live boards it is linked to.
type RulePlace struct {
	Path   string
	Boards []string
}

// LockSilences takes the lock of a save of the organisation's silences and returns the time by which it counts, the
// database's. It waits for the deadlines that are being decided; the caller bounds that wait (SetLockTimeout).
func (t *OrgTx) LockSilences(ctx context.Context) (time.Time, error) {
	return time.Time{}, nil
}

// LockSilencesShared is LockSilences for a deadline: many at once, none beside a save.
func (t *OrgTx) LockSilencesShared(ctx context.Context) (time.Time, error) {
	return time.Time{}, nil
}

// ActiveSilences are the silences with a window at now, by uid.
func (t *OrgTx) ActiveSilences(ctx context.Context, now time.Time) ([]ActiveSilence, error) {
	return nil, nil
}

// RulePlaces are the places of the rules, by rule id; a rule that is gone has none.
func (t *OrgTx) RulePlaces(ctx context.Context, rules []uuid.UUID) (map[uuid.UUID]RulePlace, error) {
	return nil, nil
}

// InsertSilence writes a new silence with its windows, made by r.CreatedBy at r.CreatedAt; false when the uid is taken.
func (t *OrgTx) InsertSilence(ctx context.Context, r SilenceRow, ws []SilenceWindow) (bool, error) {
	return true, nil
}

// SilenceForUpdate returns the silence, locked to COMMIT, or false when there is none.
func (t *OrgTx) SilenceForUpdate(ctx context.Context, uid string) (SilenceRow, bool, error) {
	return SilenceRow{}, false, nil
}

// SilenceWindows are the windows of the silence by their start.
func (t *OrgTx) SilenceWindows(ctx context.Context, id uuid.UUID) ([]SilenceWindow, error) {
	return nil, nil
}

// ErrSilenceChanged is an update of a silence that changed since it was read, or that was ended.
var ErrSilenceChanged = errors.New("store: the silence changed since it was read")

// UpdateSilence writes the silence as r.UpdatedBy changes it at r.UpdatedAt, over the version r.Etag, and returns the new
// one. ended: the whole of it is ended. wake: the leader has to look at the groups that it mutes. ws are its windows; nil leaves
// them alone. A stored window that was ended by hand stays whatever ws says.
func (t *OrgTx) UpdateSilence(ctx context.Context, r SilenceRow, ended, wake bool, ws []SilenceWindow) (int64, error) {
	return 0, nil
}
