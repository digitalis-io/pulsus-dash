package eval

import (
	"fmt"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Metrics are the evaluator's tick metrics (ADR-0073 §11, T16-037), counted on the leader as rule
// ticks commit (Options.Metrics). A nil *Metrics records nothing.
type Metrics struct {
	ticks *prometheus.CounterVec
	lag   prometheus.Histogram
}

// NewMetrics returns the tick metrics, registered on reg (none when reg is nil).
func NewMetrics(reg prometheus.Registerer) (*Metrics, error) { return newTickMetrics(reg) }

func newTickMetrics(reg prometheus.Registerer) (*Metrics, error) {
	m := &Metrics{
		ticks: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_ticks_total",
			Help: "Rule ticks by outcome: on_time and late are committed ticks (late: started more than 10 s after the tick, or after missed ticks); missed ticks were skipped."},
			[]string{"outcome"}),
		lag: prometheus.NewHistogram(prometheus.HistogramOpts{Name: "dash_alerting_tick_lag_seconds",
			Help:    "Time from a rule tick to the start of its evaluation, on the Postgres clock.",
			Buckets: []float64{.1, .25, .5, 1, 2, 5, 10, 20, 30, 60, 120}}),
	}
	for _, o := range []string{"on_time", "late", "missed"} {
		m.ticks.WithLabelValues(o)
	}
	if reg == nil {
		return m, nil
	}
	for _, c := range []prometheus.Collector{m.ticks, m.lag} {
		if err := reg.Register(c); err != nil {
			return nil, fmt.Errorf("evaluator metrics: %w", err)
		}
	}
	return m, nil
}

// observe records one committed rule tick that started at started, after the missed range (nil
// when none). Late is judged as rule_eval_stats judges it.
func (m *Metrics) observe(tick, started time.Time, missed *core.MissedRange) {
	if m == nil {
		return
	}
	lag := started.Sub(tick)
	m.lag.Observe(max(lag, 0).Seconds())
	if lag > lateAfter || missed != nil {
		m.ticks.WithLabelValues("late").Inc()
	} else {
		m.ticks.WithLabelValues("on_time").Inc()
	}
	if missed != nil && missed.N > 0 {
		m.ticks.WithLabelValues("missed").Add(float64(missed.N))
	}
}
