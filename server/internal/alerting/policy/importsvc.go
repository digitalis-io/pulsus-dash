package policy

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// ImportOptions are an import's mode: a dry run writes nothing; a commit saves when IfMatch is the
// head.
type ImportOptions struct {
	DryRun  bool
	IfMatch int64
}

// ImportDiff is the change an import makes to the head: route and inhibition rule ids.
type ImportDiff struct {
	Routes       DiffIDs `json:"routes"`
	InhibitRules DiffIDs `json:"inhibitRules"`
}

// DiffIDs are ids added, removed and changed.
type DiffIDs struct {
	Added   []string `json:"added"`
	Removed []string `json:"removed"`
	Changed []string `json:"changed"`
}

// ImportResult is an import's answer (#635 §3.3).
type ImportResult struct {
	DryRun    bool
	View      View
	Changed   bool
	Version   int64
	Diff      ImportDiff
	Ignored   []string
	Receivers []ImportReceiver
}

// Import converts a YAML route block and, unless a dry run, saves it as the next version.
func (s *Service) Import(ctx context.Context, rc *core.RequestCtx, raw []byte, o ImportOptions) (ImportResult, error) {
	return ImportResult{}, nil
}

// Export writes a version ("routed" or "head", the default) as YAML with its version.
func (s *Service) Export(ctx context.Context, rc *core.RequestCtx, version string) ([]byte, int64, error) {
	return nil, 0, nil
}
