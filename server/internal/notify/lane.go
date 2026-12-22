package notify

import (
	"context"
	"time"
)

// The order of a lane's jobs (#772, ADR-0086).
const (
	// orderPassAfter is how long a job waits at most for an earlier one's due time before it passes it:
	// longer than any wait of the default retries (16 s, T16-014).
	orderPassAfter = 20 * time.Second
	// A job is stuck when more than stuckClaims of its claims made no send and it is older than stuckAge;
	// it is then looked at every stuckPark, longer than orderPassAfter, so its lane passes it.
	stuckClaims = 3
	stuckAge    = time.Minute
	stuckPark   = 30 * time.Second
)

// stuck reports whether a job that waits in order (a lane of a kind that is not Ordered) keeps failing
// before its send, so that it would block its lane: due again at once each time. A drain's cancelled run is
// no failure. Holds count as claims too, so one failed load can park an old, held job for
// stuckPark; a newer message that is frozen meanwhile takes over nothing from it, as from any stuck one.
func (r *job) stuck(ctx context.Context) bool {
	return r.inOrder() && ctx.Err() == nil && r.j.ClaimToken-r.j.Attempt > stuckClaims && r.j.DBNow.Sub(r.j.CreatedAt) > stuckAge
}

// inOrder reports whether the job is one of a lane whose messages are all sent, in turn (#772).
func (r *job) inOrder() bool {
	return r.j.OrderKey != nil && r.j.OrderSeq != nil && !IsOrdered(r.j.IntegrationKind)
}
