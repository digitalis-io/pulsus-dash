package gateway

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// RetentionPolicies is the retention service the routes use (#641): a stub until the routes land.
type RetentionPolicies interface {
	Get(ctx context.Context, rc *core.RequestCtx) ([]core.RetentionPolicy, error)
	Set(ctx context.Context, rc *core.RequestCtx, d core.RetentionDomain, class int64) (core.RetentionPolicy, bool, error)
}
