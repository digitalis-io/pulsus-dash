package eval

import (
	"fmt"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Metrics are the evaluator's tick metrics (ADR-0073 §11, T16-037), counted on the leader as rule
// ticks commit (Options.Metrics), and the rule cache's skipped rules, set on every server. A nil *Metrics records nothing.
type Metrics struct {
	ticks *prometheus.CounterVec
	lag   prometheus.Histogram
	// The heartbeat's (#645 §3.6): its ticks by outcome, and the age of the oldest organisation's
	// last committed tick on the leader (0 off the leader).
	hbTicks *prometheus.CounterVec
	hbAge   prometheus.Gauge
	// skipped is the live rules this server leaves out, by skip reason (#888), set at each refresh.
	skipped *prometheus.GaugeVec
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
	m.hbTicks = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_heartbeat_ticks_total",
		Help: "Heartbeat ticks by outcome: committed, failed (retried after 1 s), fenced (the term ended), superseded (replaced by the organisation's newer tick before it was written) or stale (older than 40 s when its write would start: not written)."}, []string{"outcome"})
	m.hbAge = prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_heartbeat_age_seconds",
		Help: "On the leader, the largest time since an organisation's last committed heartbeat tick, on the Postgres clock; 0 elsewhere."})
	m.skipped = prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: "dash_alerting_rules_skipped",
		Help: "Live alert rules this server cannot evaluate, by reason, at its last refresh of the rules: decode, schema_too_new (saved by a newer release), unsupported, invalid or unknown_binding. Every server reports its own count, leading or not: alert on the maximum over the servers, not the sum."}, []string{"reason"})
	for _, r := range skipReasons {
		m.skipped.WithLabelValues(r)
	}
	for _, o := range []string{"on_time", "late", "missed"} {
		m.ticks.WithLabelValues(o)
	}
	for _, o := range []string{"committed", "failed", "fenced", "superseded", "stale"} {
		m.hbTicks.WithLabelValues(o)
	}
	if reg == nil {
		return m, nil
	}
	for _, c := range []prometheus.Collector{m.ticks, m.lag, m.hbTicks, m.hbAge, m.skipped} {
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

// rulesSkipped sets the skipped rules of a refresh, 0 for a reason n lacks.
func (m *Metrics) rulesSkipped(n map[string]int) {
	if m == nil {
		return
	}
	for _, r := range skipReasons {
		m.skipped.WithLabelValues(r).Set(float64(n[r]))
	}
}

// heartbeatTick counts one heartbeat tick's outcome. It never blocks (a Prometheus counter's atomic
// add, no callback): the heartbeat writer calls it from its write goroutines (#737).
func (m *Metrics) heartbeatTick(outcome string) {
	if m == nil {
		return
	}
	m.hbTicks.WithLabelValues(outcome).Inc()
}

// heartbeatAge sets the age gauge.
func (m *Metrics) heartbeatAge(age time.Duration) {
	if m == nil {
		return
	}
	m.hbAge.Set(max(age, 0).Seconds())
}

// heartbeatAges sets the age gauge to the largest age of the term's heartbeat rules' last commit.
func (m *Metrics) heartbeatAges(t *term, now time.Time) {
	if m == nil {
		return
	}
	var age time.Duration
	for _, rs := range t.rules {
		if rs.heartbeat && !rs.lastDone.IsZero() {
			age = max(age, now.Sub(rs.lastDone))
		}
	}
	m.hbAge.Set(age.Seconds())
}
