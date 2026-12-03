package gateway

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// RedactionPolicies is the redaction policy service the routes use (redact.Service).
type RedactionPolicies interface {
	Get(ctx context.Context, rc *core.RequestCtx) (redact.View, error)
	Save(ctx context.Context, rc *core.RequestCtx, ifMatch int64, raw []byte) (redact.SaveResult, error)
	Test(ctx context.Context, rc *core.RequestCtx, draft []byte, kv []redact.KV) ([]redact.KV, error)
}
