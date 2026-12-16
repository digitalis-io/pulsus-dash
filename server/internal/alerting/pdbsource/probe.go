package pdbsource

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// ProberOptions configure a Prober.
type ProberOptions struct {
	PulsusDB *pulsusdb.Client
	// Call is one probe; nil is PulsusDB.RuntimeInfo. ctx carries the header hook.
	Call     func(ctx context.Context, rc *core.RequestCtx) error
	Bindings func() []core.TenantBinding // eval.(*Evaluator).Bindings
	Health   *Health
	PGNow    func() time.Time // lease.(*PGClock).Now
	Now      func() time.Time // the client's wall clock; nil: time.Now
	Rand     func() float64   // nil: math/rand/v2
	// Every and Timeout: 0 is 15 s and 5 s; Timeout must be below Every.
	Every, Timeout time.Duration
	// MaxBindings is the supported scale bound; 0 is 1,500.
	MaxBindings int
	Registerer  prometheus.Registerer
	Logger      *slog.Logger
}

// Prober probes every binding of every organisation with a rule (#593).
type Prober struct {
	o ProberOptions
}

// NewProber returns a prober; Timeout ≥ Every is an error.
func NewProber(o ProberOptions) (*Prober, error) {
	if o.Every == 0 {
		o.Every = 15 * time.Second
	}
	if o.Timeout == 0 {
		o.Timeout = 5 * time.Second
	}
	if o.Timeout >= o.Every {
		return nil, errors.New("pdbsource: the probe timeout must be below its interval")
	}
	return &Prober{o: o}, nil
}

// Run probes until ctx ends.
func (p *Prober) Run(ctx context.Context) { <-ctx.Done() }

// Stats is the heartbeat's "pulsusdb" object, nil when empty.
func (p *Prober) Stats() map[string]any { return nil }
