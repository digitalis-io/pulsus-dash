package dispatch

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// activate is the start of a leader pass (#633 §4.1): pending or deactivated rate limits become
// active once every live member is capable and the last non-capable heartbeat is older than the
// liveness TTL plus the longest claim lease; webhook_auth_v1 the same way (#602). The state is then read every pass, so the gauge
// follows a deactivation by a non-capable heartbeat too; a change of state is logged. A failure is
// counted and left for the next pass.
func (d *Dispatcher) activate(ctx context.Context) {
	if _, err := d.o.DB.Activate(ctx); err != nil {
		if ctx.Err() == nil {
			d.failed("activate", core.OrgID{}, err)
		}
		return
	}
	state, err := d.o.DB.LimitsStateNow(ctx)
	if err != nil {
		if ctx.Err() == nil {
			d.failed("activate", core.OrgID{}, err)
		}
		return
	}
	v := 0.0
	if state == "active" {
		v = 1
	}
	d.m.limitsActive.Set(v)
	if state != d.limitsState {
		if d.limitsState != "" {
			d.log.Info("alerting_rate_limits_state", "state", store.APILimitsState(state), "was", store.APILimitsState(d.limitsState))
		}
		d.limitsState = state
	}
	d.activateWebhookAuth(ctx)
}

// activateWebhookAuth is the same rule for webhook_auth_v1 (#602, ADR-0085): its row becomes
// active once every live member has the capability and the last member without it was seen more
// than the liveness TTL plus the longest claim ago; a change of state is logged.
func (d *Dispatcher) activateWebhookAuth(ctx context.Context) {
	if _, err := d.o.DB.ActivateCap(ctx, core.CapWebhookAuthV1); err != nil {
		if ctx.Err() == nil {
			d.failed("activate", core.OrgID{}, err)
		}
		return
	}
	state, err := d.o.DB.CapState(ctx, core.CapWebhookAuthV1)
	if err != nil {
		if ctx.Err() == nil {
			d.failed("activate", core.OrgID{}, err)
		}
		return
	}
	if state != d.webhookAuthState {
		if d.webhookAuthState != "" {
			d.log.Info("alerting_capability_state", "capability", core.CapWebhookAuthV1, "state", state, "was", d.webhookAuthState)
		}
		d.webhookAuthState = state
	}
}
