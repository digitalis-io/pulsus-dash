package dispatch

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Owner-of-origin routing (#703 part 1, T16 §4.8.2, ADR-0083): a group placed under @owner:<ref>
// pages, at each deadline, the owner of the entity fixed at its first page (before it, the
// incident's origin entity, else the alert's entity), else <ref>. The ownership comes from the
// Owners seam, read once per organisation and pass outside the fenced transaction, bounded in time
// and in calls.

// OwnerView is one organisation's ownership at one instant: immutable, in memory and safe for
// concurrent use. Receiver MUST NOT block or do I/O: it runs inside the fenced flush.
type OwnerView interface {
	// Receiver is the owner team of entity and the contact point uid that pages it; ok is false
	// when the entity has no owner.
	Receiver(entity string) (team, uid string, ok bool)
}

// Owners is the ownership seam (part 2 implements it over the entity catalogue's ownership and a
// team to contact point mapping). View MUST return promptly once ctx is cancelled; the dispatcher
// does not rely on it.
type Owners interface {
	View(ctx context.Context, org core.OrgID) (OwnerView, error)
}

// OwnerTimeout bounds one View call.
const OwnerTimeout = 250 * time.Millisecond

// The reasons of dash_alerting_owner_view_unavailable_total.
const (
	viewError   = "error"
	viewTimeout = "timeout"
	viewBusy    = "busy"
)

// The sources of dash_alerting_owner_receiver_total.
const (
	sourceOrigin = "origin"
	sourceAlert  = "alert_entity"
	sourceFrozen = "frozen"
	sourceRoute  = "route"
	sourceKept   = "kept"
)

// errNoView is a nil view with no error.
var errNoView = errors.New("dispatch: the ownership seam returned no view")

// ownerCaller calls Owners.View with at most one call per organisation in flight, each in its own
// goroutine under a context of timeout. The caller waits at most timeout: a call still running is
// abandoned, and its late result is discarded when it returns, which frees the organisation's slot
// (until then the organisation is busy and no call is made).
type ownerCaller struct {
	o       Owners
	m       *metrics
	timeout time.Duration
	mu      sync.Mutex
	busy    map[core.OrgID]bool
}

func newOwnerCaller(o Owners, m *metrics, timeout time.Duration) *ownerCaller {
	return &ownerCaller{o: o, m: m, timeout: timeout, busy: map[core.OrgID]bool{}}
}

// viewResult is one View call's result.
type viewResult struct {
	v   OwnerView
	err error
}

// view returns the organisation's view, or false (counted by reason) when the call failed, timed
// out or the previous call has not returned.
func (c *ownerCaller) view(ctx context.Context, org core.OrgID) (OwnerView, bool) {
	c.mu.Lock()
	if c.busy[org] {
		c.mu.Unlock()
		c.m.ownerUnavailable.WithLabelValues(viewBusy).Inc()
		return nil, false
	}
	c.busy[org] = true
	c.mu.Unlock()
	done := make(chan viewResult, 1) // buffered: an abandoned call never blocks
	cctx, cancel := context.WithTimeout(ctx, c.timeout)
	go func() {
		defer cancel()
		v, err := c.o.View(cctx, org)
		if err == nil && v == nil {
			err = errNoView
		}
		c.mu.Lock()
		delete(c.busy, org)
		c.mu.Unlock()
		done <- viewResult{v: v, err: err}
	}()
	t := time.NewTimer(c.timeout)
	defer t.Stop()
	select {
	case r := <-done:
		switch {
		case r.err == nil:
			return r.v, true
		case errors.Is(r.err, context.DeadlineExceeded):
			c.m.ownerUnavailable.WithLabelValues(viewTimeout).Inc()
		default:
			c.m.ownerUnavailable.WithLabelValues(viewError).Inc()
		}
	case <-t.C:
		c.m.ownerUnavailable.WithLabelValues(viewTimeout).Inc()
	case <-ctx.Done():
		c.m.ownerUnavailable.WithLabelValues(viewTimeout).Inc()
	}
	return nil, false
}

// inFlight reports whether a call of org has not returned.
func (c *ownerCaller) inFlight(org core.OrgID) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.busy[org]
}

// resolveOwner is the first entity of the chain with an owner in v ("" entries skipped): its
// contact point uid, team and the entity; ok is false when none has one (or v is nil).
func resolveOwner(v OwnerView, entities []string) (uid, team, entity string, ok bool) {
	if v == nil {
		return "", "", "", false
	}
	for _, e := range entities {
		if e == "" {
			continue
		}
		if t, u, ok := v.Receiver(e); ok {
			return u, t, e, true
		}
	}
	return "", "", "", false
}

// alertEntityOf is the alert entity of a group's episodes at w: the entity_id label of the
// earliest (start, key) episode active at w that carries one, else of the earliest of all that
// carries one; "" when none does.
func alertEntityOf(eps []Episode, w time.Time) string {
	sorted := slices.Clone(eps)
	slices.SortStableFunc(sorted, func(a, b Episode) int {
		if c := a.Start.Compare(b.Start); c != 0 {
			return c
		}
		return slices.Compare(a.Key[:], b.Key[:])
	})
	for _, active := range []bool{true, false} {
		for i := range sorted {
			if active && !sorted[i].activeAt(w) {
				continue
			}
			if e := sorted[i].Labels["entity_id"]; e != "" {
				return e
			}
		}
	}
	return ""
}

// noOwners is the view of an organisation when Owners is unset: no entity has an owner.
type noOwners struct{}

func (noOwners) Receiver(string) (string, string, bool) { return "", "", false }

// passView is an organisation's view for one pass: ok false when it was unavailable.
type passView struct {
	v  OwnerView
	ok bool
}

// ownerView is the organisation's view for this pass, read once (outside any transaction): with
// Owners unset, a view without owners.
func (d *Dispatcher) ownerView(ctx context.Context, org core.OrgID) passView {
	if pv, ok := d.views[org]; ok {
		return pv
	}
	pv := passView{v: noOwners{}, ok: true}
	if d.owners != nil {
		pv.v, pv.ok = d.owners.view(ctx, org)
	}
	d.views[org] = pv
	return pv
}
