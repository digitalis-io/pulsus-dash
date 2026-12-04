package gateway

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// NotificationPolicies is the notification policy service the routes use (policy.Service).
type NotificationPolicies interface {
	Get(ctx context.Context, rc *core.RequestCtx) (policy.View, error)
	Save(ctx context.Context, rc *core.RequestCtx, ifMatch int64, raw []byte) (policy.SaveResult, error)
	Simulate(ctx context.Context, rc *core.RequestCtx, req policy.SimRequest) (policy.SimResult, error)
}
