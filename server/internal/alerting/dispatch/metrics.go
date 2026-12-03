package dispatch

import "github.com/prometheus/client_golang/prometheus"

// metrics are the dispatcher's metrics (#601 §4.6). The gauges are refreshed every 15 s while
// leading and zeroed when the term ends; the counters count committed decisions only.
type metrics struct {
	pending  prometheus.Gauge
	oldest   prometheus.Gauge
	groups   prometheus.Gauge
	sent     *prometheus.CounterVec
	jobs     prometheus.Counter
	skipped  *prometheus.CounterVec
	deferred prometheus.Counter
	failed   *prometheus.CounterVec
	lag      prometheus.Histogram
}

func newMetrics(reg prometheus.Registerer) (*metrics, error) {
	m := &metrics{
		pending: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_outbox_pending",
			Help: "Outbox events not yet ingested by the dispatcher, over every organisation."}),
		oldest: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_outbox_oldest_pending_seconds",
			Help: "Age of the oldest pending outbox event since it became visible."}),
		groups: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_dispatch_groups",
			Help: "Aggregation groups the dispatcher holds, over every organisation."}),
		sent: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_notifications_total",
			Help: "Notifications the dispatcher recorded in nflog, by reason."}, []string{"reason"}),
		jobs: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_dispatch_jobs_total",
			Help: "Delivery jobs the dispatcher enqueued."}),
		skipped: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_dispatch_skipped_total",
			Help: "Deadlines that would have notified but had nowhere to go, by reason."}, []string{"reason"}),
		deferred: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_dispatch_deferred_total",
			Help: "Deadlines deferred until their rule's events up to the cutoff were ingested."}),
		failed: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_dispatch_failed_total",
			Help: "Failed dispatcher steps, by stage."}, []string{"stage"}),
		lag: prometheus.NewHistogram(prometheus.HistogramOpts{Name: "dash_alerting_dispatch_flush_lag_seconds",
			Help:    "Time from a group's deadline to its decision.",
			Buckets: []float64{0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300}}),
	}
	if reg == nil {
		return m, nil
	}
	for _, c := range []prometheus.Collector{m.pending, m.oldest, m.groups, m.sent, m.jobs, m.skipped, m.deferred, m.failed, m.lag} {
		if err := reg.Register(c); err != nil {
			return nil, err
		}
	}
	return m, nil
}
