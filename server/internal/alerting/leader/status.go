package leader

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// errNoStatus is Status without a status reader (no DB and no Deps.Status).
var errNoStatus = errors.New("leader: no status reader")

// syncHint is the remedy logged with alerting_sync_standby_missing.
const syncHint = "run Postgres with a synchronous standby (synchronous_standby_names): an asynchronous failover can lose committed " +
	"alerting writes, and notifications from the lost window may be sent twice (T19-019)"

// Status is GET /api/dash/v1/alerting/status (T16-039): the Postgres snapshot of the lease, the
// live members and org's alerting health, with this replica's instance id and clock offset. Any
// replica answers it, leader or not.
func (c *Candidate) Status(ctx context.Context, org core.OrgID) (core.AlertingStatus, error) {
	var db StatusDB = c.d.Status
	if db == nil {
		if c.d.DB == nil {
			return core.AlertingStatus{}, errNoStatus
		}
		db = c.d.DB
	}
	st, err := db.AlertingStatus(ctx, org)
	if err != nil {
		return core.AlertingStatus{}, err
	}
	st.Self = c.d.Self.Instance
	if c.d.Lease != nil {
		st.ClockOffset = c.d.Lease.Clock().Offset()
	}
	return st, nil
}

// checkSyncStandby runs the T19-019 check after a heartbeat: with more than one live candidate and
// no synchronous standby it logs alerting_sync_standby_missing and returns true (the caller then
// stops checking). A failed read is not logged: the next heartbeat retries it.
func (c *Candidate) checkSyncStandby(ctx context.Context) bool {
	cctx, cancel := context.WithTimeout(ctx, heartbeatTimeout)
	defer cancel()
	live, sync, err := c.d.SyncStandby(cctx)
	if err != nil || live < 2 || sync {
		return false
	}
	c.log.Warn("alerting_sync_standby_missing", "live_candidates", live, "hint", syncHint)
	return true
}
