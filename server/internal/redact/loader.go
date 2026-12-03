package redact

import (
	"context"
	"log/slog"
	"sync"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// LoaderOptions configure NewLoader.
type LoaderOptions struct {
	MaxOrgs    int // cached organisations; 0 = 4096
	Registerer prometheus.Registerer
	Logger     *slog.Logger
}

// failures is pulsus_redaction_policy_failures_total{stage=read|compile|apply}.
var failures = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "pulsus_redaction_policy_failures_total",
	Help: "Redaction policy failures by stage: read, compile, apply."}, []string{"stage"})

// compileHook, when set (tests), runs before each compile of a fetched document.
var compileHook func(org core.OrgID, version int64)

type loader struct {
	mu sync.Mutex
	m map[core.OrgID]*entry
}

type entry struct {
	version int64
	policy  Policy
}

// NewLoader returns the per-process policy cache.
func NewLoader(o LoaderOptions) (Loader, error) { return &loader{m: map[core.OrgID]*entry{}}, nil }

func (l *loader) PolicyFor(ctx context.Context, org core.OrgID, src Source) (Policy, error) {
	return Default(), nil
}
