package notify

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Options configure a Worker.
type Options struct {
	DB        *store.Db
	Secrets   *secrets.Store
	Egress    *egress.Client
	Redaction redact.Loader // nil = redact.DefaultLoader()
	Workers   int           // concurrent runs, 1–256
	Poll      time.Duration // claim poll, ±20 % jitter
	PublicURL string
	Version   string
	Logger    *slog.Logger
	// Registerer receives the delivery metrics (nil: kept unregistered).
	Registerer prometheus.Registerer
	// Rand is the jitter source in [0, 1) (nil = math/rand/v2).
	Rand func() float64

	hooks      hooks
	statsEvery time.Duration // the stats loop's interval (tests; 0 = 15 s)
}

// hookPoint is a point of a run where a test hook is called.
type hookPoint int

const (
	hookBeforeCheck hookPoint = iota // after the load, before the local deadline check
	hookBeforeMark                   // after the check, before MarkSendStarted
	hookAfterMark                    // after the mark, before the send
	hookAfterSend                    // after the send, before the finalise
)

// HookInfo describes the run at a hook point.
type HookInfo struct {
	Job     uuid.UUID
	Token   int64
	Attempt int64
	Plains  []secrets.Plain
}

// hooks are itest hooks; nil in production. at returning false ends the run there without
// finalising (a crash). finalised reports the rows the job's finaliser changed.
type hooks struct {
	at        func(p hookPoint, info *HookInfo) bool
	finalised func(info *HookInfo, rows int64)
}

// Worker claims and delivers jobs. Run it on every serve process.
type Worker struct {
	o  Options
	id uuid.UUID
}

// NewWorker returns a worker and registers its metrics.
func NewWorker(o Options) (*Worker, error) {
	return nil, errors.New("notify: not implemented")
}

// Run claims and delivers until ctx ends or Shutdown is called.
func (w *Worker) Run(ctx context.Context) {}

// Shutdown stops claiming and waits for the runs in flight until ctx ends, then cancels them.
func (w *Worker) Shutdown(ctx context.Context) error { return errors.New("notify: not implemented") }

// Prune deletes, per organisation, jobs finished more than keep ago.
func (w *Worker) Prune(ctx context.Context, keep time.Duration) (int64, error) {
	return 0, errors.New("notify: not implemented")
}
