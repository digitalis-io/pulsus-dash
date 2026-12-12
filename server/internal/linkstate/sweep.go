package linkstate

import (
	"context"
	"log/slog"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// SweepOptions are a sweeper's options.
type SweepOptions struct {
	Budget   int
	Interval time.Duration
	Now      func() time.Time
}

// Sweeper fixes stale link rows.
type Sweeper struct {
	db         *store.Db
	logger     *slog.Logger
	o          SweepOptions
	beforeEval func(org core.OrgID, uid string) error
}

// NewSweeper returns a sweeper over db.
func NewSweeper(db *store.Db, logger *slog.Logger, o SweepOptions) *Sweeper {
	return &Sweeper{db: db, logger: logger, o: o}
}

// Run sweeps until ctx ends.
func (s *Sweeper) Run(ctx context.Context) {}

// Pass runs one pass and returns the boards it evaluated.
func (s *Sweeper) Pass(ctx context.Context) (int, error) { return 0, nil }
