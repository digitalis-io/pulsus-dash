package dispatch

import (
	"context"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// OwnerView is one organisation's ownership at one instant (#703 §3.3): immutable, in memory and
// safe for concurrent use. Receiver MUST NOT block or do I/O: it runs inside the fenced flush.
type OwnerView interface {
	// Receiver is the owner team of entity and the contact point uid that pages it; ok is false
	// when the entity has no owner.
	Receiver(entity string) (team, uid string, ok bool)
}

// Owners is the ownership seam (#703 part 1; part 2 implements it over the entity catalogue's
// ownership and the team to contact point mapping). View MUST return promptly once ctx is
// cancelled; the dispatcher does not rely on it.
type Owners interface {
	View(ctx context.Context, org core.OrgID) (OwnerView, error)
}

// OwnerTimeout bounds one View call.
const OwnerTimeout = 250 * time.Millisecond

// ownerCaller calls Owners.View for at most one call per organisation at a time.
type ownerCaller struct {
	o       Owners
	m       *metrics
	timeout time.Duration
}

func newOwnerCaller(o Owners, m *metrics, timeout time.Duration) *ownerCaller {
	return &ownerCaller{o: o, m: m, timeout: timeout}
}

// view returns the organisation's view.
func (c *ownerCaller) view(ctx context.Context, org core.OrgID) (OwnerView, bool) { return nil, false }

// inFlight reports whether a call of org has not returned.
func (c *ownerCaller) inFlight(org core.OrgID) bool { return false }

// resolveOwner is the first of entities with an owner.
func resolveOwner(v OwnerView, entities []string) (uid, team, entity string, ok bool) {
	return "", "", "", false
}

// alertEntityOf is the alert entity of a group's episodes at w.
func alertEntityOf(eps []Episode, w time.Time) string { return "" }
