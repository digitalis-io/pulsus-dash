// Package overlays is the board overlay read (#526 part A, T16-035): one READ ONLY snapshot per
// request returns every linked rule of a board the caller may read, once, with its panels, live
// state and counts, and its proven lane history in the window: spans, steps, marks and problem
// keys (§4.2). SQL stays in internal/store (T11-023).
package overlays

import (
	"context"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Service implements core.AlertOverlays over the store and the redaction loader.
type Service struct {
	db     *store.Db
	pol    redact.Loader
	filter core.RuleReadFilter
	now    func() time.Time
}

var _ core.AlertOverlays = (*Service)(nil)

// New returns the service over db (the pulsus_app pool), the process's policy loader and the rule
// read filter (nil: core.AllRulesReadable).
func New(db *store.Db, pol redact.Loader, filter core.RuleReadFilter) *Service {
	if filter == nil {
		filter = core.AllRulesReadable
	}
	return &Service{db: db, pol: pol, filter: filter, now: time.Now}
}

// BoardOverlays implements core.AlertOverlays.
func (s *Service) BoardOverlays(ctx context.Context, rc *core.RequestCtx, boardUID string, from, to time.Time) ([]byte, error) {
	return nil, nil
}
