package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The ack write and the live feed's reads (#640 §3.3, T11 §4.6). Every statement runs in the
// caller's organisation-bound transaction and names org_id (T11-002).

var errAckTODO = errors.New("store: not implemented")

// AckInstance is an instance of a live rule locked for an ack (LockInstanceForAck): its key and
// display fields, its episode and ack columns, and the rule's head version and severity.
type AckInstance struct {
	InstanceRecord
	RuleVersion int64
}

// AckSet is the ack columns an ack writes; nil clears them (unack).
type AckSet struct {
	By      uuid.UUID
	At      time.Time
	Episode int64
}

// AckLogRow is one alert_ack_log row; RuleUID is the rule's uid ("" when the rule is gone) and
// RuleDeleted whether it is soft-deleted.
type AckLogRow struct {
	Seq         int64
	At          time.Time
	Rule        uuid.UUID
	RuleUID     string
	RuleDeleted bool
	LabelsHash  [8]byte
	Acked       bool
	Actor       core.Actor
}

// HumanTransition is the alert_transitions row of an ack or unack (#640 §4.1 step 6).
type HumanTransition struct {
	core.TransitionRow
	Actor core.Actor
}

// HumanEvent is the alert_events row of an ack or unack (#640 §4.1 step 7): kind flag, fencing
// NULL, visible at once.
type HumanEvent struct {
	Rule       uuid.UUID
	LabelsHash [8]byte
	IdemKey    [32]byte
	Body       []byte
	Visible    time.Time
}

// FeedRule is a rule as the feed resolves it: its uid and whether it is deleted.
type FeedRule struct {
	UID     string
	Deleted bool
}

// ClockTimestamp reads clock_timestamp() once.
func (t *OrgTx) ClockTimestamp(ctx context.Context) (time.Time, error) {
	return time.Time{}, errAckTODO
}

// LockInstanceForAck locks one instance of a live rule (FOR NO KEY UPDATE), or core.ErrNotFound.
func (t *OrgTx) LockInstanceForAck(ctx context.Context, rule uuid.UUID, lh [8]byte) (AckInstance, error) {
	return AckInstance{}, errAckTODO
}

// InstanceBinding is the tenant binding of the instance's newest transition; false when it has none.
func (t *OrgTx) InstanceBinding(ctx context.Context, rule uuid.UUID, lh [8]byte) (uuid.UUID, bool, error) {
	return uuid.Nil, false, errAckTODO
}

// SetAck writes the ack columns of one instance (nil: clears them). It never writes state.
func (t *OrgTx) SetAck(ctx context.Context, rule uuid.UUID, lh [8]byte, a *AckSet) error {
	return errAckTODO
}

// NextAckSeq takes the organisation's next ack seq, locking its seq row to COMMIT.
func (t *OrgTx) NextAckSeq(ctx context.Context) (int64, error) { return 0, errAckTODO }

// InsertAckLog writes one ack log row.
func (t *OrgTx) InsertAckLog(ctx context.Context, r AckLogRow) error { return errAckTODO }

// AckSeqNow reads the organisation's last ack seq and its pruned_through (0, 0 without a row).
func (t *OrgTx) AckSeqNow(ctx context.Context) (seq, prunedThrough int64, err error) {
	return 0, 0, errAckTODO
}

// AckLogPage reads up to limit log rows with after < seq ≤ high in seq order, and pruned_through,
// in one statement.
func (t *OrgTx) AckLogPage(ctx context.Context, after, high int64, limit int) (int64, []AckLogRow, error) {
	return 0, nil, errAckTODO
}

// PruneAckLog deletes the contiguous prefix of the log older than cutoff and moves
// pruned_through; it returns the rows deleted.
func (t *OrgTx) PruneAckLog(ctx context.Context, cutoff time.Time) (int64, error) {
	return 0, errAckTODO
}

// InsertHumanTransition writes an ack's transition row.
func (t *OrgTx) InsertHumanTransition(ctx context.Context, r HumanTransition) error {
	return errAckTODO
}

// InsertHumanEvent writes an ack's outbox event and returns its id.
func (t *OrgTx) InsertHumanEvent(ctx context.Context, e HumanEvent) (int64, error) {
	return 0, errAckTODO
}

// FeedInstancesByKeys reads the given instances of live rules with their labels.
func (t *OrgTx) FeedInstancesByKeys(ctx context.Context, keys []core.InstanceKey) (map[core.InstanceKey]InstanceRecord, error) {
	return nil, errAckTODO
}

// FeedLiveInstances reads one page of live instances (state ≠ normal) of the given live rules
// (every live rule when rules is nil), strictly after (afterRule, afterHash).
func (t *OrgTx) FeedLiveInstances(ctx context.Context, rules []uuid.UUID, afterRule uuid.UUID, afterHash []byte, limit int) ([]InstanceRecord, error) {
	return nil, errAckTODO
}

// FeedRules reads the uid and deleted flag of the given rules.
func (t *OrgTx) FeedRules(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]FeedRule, error) {
	return nil, errAckTODO
}

// FeedRuleIDs resolves live rule uids to ids; an unknown or deleted uid is absent.
func (t *OrgTx) FeedRuleIDs(ctx context.Context, uids []string) (map[string]uuid.UUID, error) {
	return nil, errAckTODO
}

// ListenNotices LISTENs on chs on one hijacked lease connection and sends each notification on
// out without blocking; ready gets a non-blocking send on every (re)LISTEN and on every notice out
// could not take. It returns nil when ctx ends.
func (d *Db) ListenNotices(ctx context.Context, chs []core.NotifyChannel, out chan<- core.Notice, ready chan<- struct{}) error {
	return errAckTODO
}
