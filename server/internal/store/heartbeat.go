package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The heartbeat's statements (#645, T11 §4.6): the evaluator's event, the dispatcher's schedule
// state and enqueue, the contact-point flag and the deployment heartbeat's provisioning.

var errHeartbeatTODO = errors.New("store: heartbeat not implemented")

// HeartbeatState is an organisation's heartbeat_state row.
type HeartbeatState struct {
	RoutedTickAt  *time.Time
	RoutedEventID *int64
	SchedAt       *time.Time
	SchedTickAt   *time.Time
	EnqueuedAt    *time.Time
	Jobs          int32
	StaleAt       *time.Time
	Blocked       string // "" or no_destination
	Fencing       int64
}

// HeartbeatOrgIDs lists the organisations with a live heartbeat contact point (heartbeat_org_ids).
func (d *Db) HeartbeatOrgIDs(ctx context.Context) ([]core.OrgID, error) { return nil, errHeartbeatTODO }

// InsertHeartbeatEvent inserts the organisation's heartbeat event for ev.Tick; ok is false for a
// replay (its key is taken), which inserts nothing.
func (t *OrgTx) InsertHeartbeatEvent(ctx context.Context, ev core.HeartbeatEvent) (int64, bool, error) {
	return 0, false, errHeartbeatTODO
}

// HeartbeatStateForUpdate creates the organisation's heartbeat_state row when absent and reads it
// FOR UPDATE.
func (t *OrgTx) HeartbeatStateForUpdate(ctx context.Context) (HeartbeatState, error) {
	return HeartbeatState{}, errHeartbeatTODO
}

// SaveHeartbeatState writes the row.
func (t *OrgTx) SaveHeartbeatState(ctx context.Context, st HeartbeatState) error {
	return errHeartbeatTODO
}

// HeartbeatContactForShare reads the live heartbeat contact point FOR SHARE.
func (t *OrgTx) HeartbeatContactForShare(ctx context.Context) (ContactPointRow, bool, error) {
	return ContactPointRow{}, false, errHeartbeatTODO
}

// HeartbeatClock is clock_timestamp().
func (t *OrgTx) HeartbeatClock(ctx context.Context) (time.Time, error) {
	return time.Time{}, errHeartbeatTODO
}

// EnqueueHeartbeatJobs inserts every job, or none when the statement's clock is past freshUntil.
func (t *OrgTx) EnqueueHeartbeatJobs(ctx context.Context, jobs []NewDeliveryJob, freshUntil time.Time) (bool, int, error) {
	return false, 0, errHeartbeatTODO
}

// HeartbeatTaken reports whether a live heartbeat contact point other than id exists.
func (t *OrgTx) HeartbeatTaken(ctx context.Context, id uuid.UUID) (bool, error) {
	return false, errHeartbeatTODO
}

// ContactPointByUIDAnyForUpdate reads the uid's row, live or deleted, FOR UPDATE.
func (t *OrgTx) ContactPointByUIDAnyForUpdate(ctx context.Context, uid string) (ContactPointRow, bool, error) {
	return ContactPointRow{}, false, errHeartbeatTODO
}

// RestoreContactPoint brings a deleted contact point back.
func (t *OrgTx) RestoreContactPoint(ctx context.Context, r ContactPointRow) error {
	return errHeartbeatTODO
}

// UpsertDeploymentHeartbeat writes the deployment heartbeat's state.
func (t *OrgTx) UpsertDeploymentHeartbeat(ctx context.Context, state core.DeploymentHeartbeat, reason string, fencing int64) error {
	return errHeartbeatTODO
}

// DeploymentHeartbeat reads the deployment heartbeat's state and the live managed point.
func (t *OrgTx) DeploymentHeartbeat(ctx context.Context) (*core.DeploymentHeartbeatStatus, error) {
	return nil, errHeartbeatTODO
}

// NotifyAlertingRules wakes every evaluator's rule cache.
func (t *OrgTx) NotifyAlertingRules(ctx context.Context) error { return errHeartbeatTODO }
