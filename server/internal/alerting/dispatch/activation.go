package dispatch

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// activate is the start of a leader pass (#633 §4.1): pending or deactivated rate limits become
// active once every live member is capable and the last non-capable heartbeat is older than the
// liveness TTL plus the longest claim lease. A change is logged and sets the gauge; the gauge is
// also read once per term. A failure is counted and left for the next pass.
func (d *Dispatcher) activate(ctx context.Context) {
	changed, err := d.o.DB.Activate(ctx)
	if err != nil {
		if ctx.Err() == nil {
			d.failed("activate", [16]byte{}, err)
		}
		return
	}
	if !changed && d.activeRead {
		return
	}
	a, err := d.o.DB.Activation(ctx)
	if err != nil {
		if ctx.Err() == nil {
			d.failed("activate", [16]byte{}, err)
		}
		return
	}
	d.activeRead = true
	v := 0.0
	if a.State == "active" {
		v = 1
	}
	d.m.limitsActive.Set(v)
	if changed {
		d.log.Info("alerting_rate_limits_state", "state", store.APILimitsState(a.State), "non_capable", a.NonCapable)
	}
}
