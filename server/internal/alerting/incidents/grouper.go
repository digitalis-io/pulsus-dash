package incidents

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Options are the grouper's dependencies. Clock is the lease's Postgres clock; Hops nil is
// SameEntity; NewID nil is uuid.New; Batch 0 is 1000 events; Budget 0 is 300 ms; a nil Registerer
// keeps the metrics unregistered.
type Options struct {
	DB         *store.Db
	Clock      func() time.Time
	Hops       Hops
	NewID      func() uuid.UUID
	Batch      int
	Budget     time.Duration
	Logger     *slog.Logger
	Registerer prometheus.Registerer
}

// Writer is a fenced writer of one term (leader.Writer).
type Writer interface {
	Fence() core.Fence
	Write(ctx context.Context, org core.OrgID, fn func(context.Context, *store.OrgTx) error) error
}

// Grouper is the leader's grouping step.
type Grouper struct {
	o Options
}

// New returns a grouper with its metrics registered on o.Registerer.
func New(o Options) (*Grouper, error) {
	return &Grouper{o: o}, nil
}

// Work is the leader's grouping pass (leader.WorkFunc).
func (g *Grouper) Work(ctx context.Context, w *leader.Writer) error { return g.Pass(ctx, w) }

// Pass is one grouping pass through w.
func (g *Grouper) Pass(ctx context.Context, w Writer) error {
	return nil
}
