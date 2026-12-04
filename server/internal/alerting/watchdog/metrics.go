package watchdog

import (
	"github.com/prometheus/client_golang/prometheus"
)

// metrics are the watchdog's metrics (plan #577 §4.3).
type metrics struct {
	passes        *prometheus.CounterVec
	lastPass      prometheus.Gauge
	leaderGap     prometheus.Gauge
	visitGap      prometheus.Histogram
	notifications *prometheus.CounterVec
}

// The notification outcomes.
const (
	outcomeEnqueued      = "enqueued"
	outcomeDelivered     = "delivered"
	outcomeFailed        = "failed"
	outcomeNoFallback    = "no_fallback"
	outcomeNoDestination = "no_destination"
	outcomeSelf          = "self"
)

func newMetrics(reg prometheus.Registerer) (*metrics, error) {
	m := &metrics{
		passes: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_watchdog_passes_total",
			Help: "Pipeline watchdog passes by outcome (ok, error)."}, []string{"outcome"}),
		lastPass: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_watchdog_last_pass_timestamp_seconds",
			Help: "Unix time of this replica's last completed watchdog pass."}),
		leaderGap: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_leader_gap_seconds",
			Help: "Seconds the alerting leader lease has been vacant, as the last watchdog pass saw it (0 while held)."}),
		visitGap: prometheus.NewHistogram(prometheus.HistogramOpts{Name: "dash_alerting_watchdog_visit_gap_seconds",
			Help:    "Time between two successive watchdog visits of one organisation (successive checked_at), by any replica.",
			Buckets: []float64{5, 15, 25, 30, 35, 45, 60, 90, 120, 300}}),
		notifications: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_pipeline_notifications_total",
			Help: "Pipeline meta notifications by outcome (enqueued, delivered, failed, no_fallback, no_destination, self)."}, []string{"outcome"}),
	}
	for _, o := range []string{"ok", "error"} {
		m.passes.WithLabelValues(o)
	}
	for _, o := range []string{outcomeEnqueued, outcomeDelivered, outcomeFailed, outcomeNoFallback, outcomeNoDestination, outcomeSelf} {
		m.notifications.WithLabelValues(o)
	}
	if reg != nil {
		for _, c := range []prometheus.Collector{m.passes, m.lastPass, m.leaderGap, m.visitGap, m.notifications} {
			if err := reg.Register(c); err != nil {
				return nil, err
			}
		}
	}
	return m, nil
}
