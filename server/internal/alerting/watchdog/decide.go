package watchdog

import (
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// DecideLane decides whether lane l sends a notification at now (plan #577 §4.2), from the
// organisation's alert rows and what the lane's receiver holds. It is pure.
func DecideLane(l Lane, rows []Row, sent []Sent, now time.Time) LanePlan {
	return LanePlan{}
}

// Settle applies the lane's settled job outcome (plan #577 §3.4 SettleLane): a delivered job
// advances the receiver's state to the job's members and the lane's cadence, and closes the
// lineage when nothing is held firing after it; a failed or expired one leaves the members
// pending. It returns the lane with the job cleared and the sent rows to write. A lane with no
// settled outcome is returned unchanged.
func Settle(l Lane, sent []Sent) (Lane, []Sent) {
	return l, nil
}

// Prepare is the lane as EnqueueLane leaves it for plan p's job (plan #577 §3.4): a lane with
// no open lineage opens newLineage with its first key (seq 1's); the sequence moves on by one;
// the job and its members are recorded. It returns the lane and the job's nflog-style key.
func Prepare(l Lane, p LanePlan, org core.OrgID, job, newLineage uuid.UUID) (Lane, [32]byte) {
	return l, [32]byte{}
}
