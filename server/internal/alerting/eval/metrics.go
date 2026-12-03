package eval

import (
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// tickMetrics are the evaluator's tick metrics (ADR-0073 §11).
type tickMetrics struct{ ticks *prometheus.CounterVec }

// newTickMetrics registers the tick metrics on reg (none when nil).
func newTickMetrics(reg prometheus.Registerer) (*tickMetrics, error) { return &tickMetrics{ticks: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "stub"}, []string{"outcome"})}, nil }

// observe records one committed rule tick.
func (m *tickMetrics) observe(tick, started time.Time, missed *core.MissedRange) {}
