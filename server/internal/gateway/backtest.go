package gateway

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// rangeReader is what a backtest reads through: the PulsusDB client's range reads.
type rangeReader interface {
	QueryRange(ctx context.Context, rc *core.RequestCtx, q pulsusdb.RangeQuery) (*pulsusdb.ResultStream, error)
	LogQueryRange(ctx context.Context, rc *core.RequestCtx, q pulsusdb.LogRangeQuery) (*pulsusdb.LogResult, error)
}

// backtestReader is the reader over the gateway's client (a test seam records it).
var backtestReader = func(c *pulsusdb.Client) rangeReader { return c }
