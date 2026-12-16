package pulsusdb

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// PatternsQuery is a /patterns call.
type PatternsQuery struct {
	Query          string
	StartMs, EndMs int64
	StepMs         int64
}

// PatternSample is one sample of a pattern series.
type PatternSample struct{ Ms, Count int64 }

// Pattern is one (pattern, level) series of a /patterns answer.
type Pattern struct {
	Template string
	Level    string
	Samples  []PatternSample
}

// PatternsResult is a /patterns answer.
type PatternsResult struct {
	Patterns     []Pattern
	Entries      int
	Completeness Completeness
}

// LogPatterns runs a /patterns call.
func (c *Client) LogPatterns(ctx context.Context, rc *core.RequestCtx, q PatternsQuery) (*PatternsResult, error) {
	return nil, protocolError()
}
