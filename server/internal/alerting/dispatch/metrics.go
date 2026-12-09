package dispatch

import "github.com/prometheus/client_golang/prometheus"

// metrics are the dispatcher's metrics (#601 §4.6). The groups gauge is refreshed every 15 s while
// leading and zeroed when the term ends; the counters count committed decisions only. The outbox
// backlog gauges are internal/alerting/backlog's, measured on every process (#580).
type metrics struct {
	groups   prometheus.Gauge
	sent     *prometheus.CounterVec
	jobs     prometheus.Counter
	skipped  *prometheus.CounterVec
	deferred prometheus.Counter
	failed   *prometheus.CounterVec
	lag      prometheus.Histogram
	// The cutover's (#575 §4.4): the oldest pending head's wait this term, the dropped cuts and the
	// switch attempts by outcome.
	pending  prometheus.Gauge
	deferCut prometheus.Counter
	cutover  *prometheus.CounterVec
	// The heartbeat's schedule steps by outcome (#645 §3.6).
	hbEnqueued *prometheus.CounterVec
	// The rate limits' (#633): coalesced notifications and digest jobs by cause, notifications
	// coalesced for an unknown host, and whether the limits are active.
	coalesced    *prometheus.CounterVec
	digestJobs   *prometheus.CounterVec
	hostUnknown  prometheus.Counter
	limitsActive prometheus.Gauge
}

func newMetrics(reg prometheus.Registerer) (*metrics, error) {
	m := &metrics{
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
		pending: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_policy_pending_seconds",
			Help: "How long the oldest saved notification policy not yet switched to has been seen pending by this leader term."}),
		deferCut: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_policy_cutover_deferred_total",
			Help: "Policy cutovers whose boundary was dropped because pre-boundary work was left (a failed or still due group)."}),
		cutover: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_dispatch_cutover_total",
			Help: "Policy switch attempts, by outcome (switched, waiting, deferred, failed)."}, []string{"outcome"}),
		coalesced: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_coalesced_total",
			Help: "Notifications coalesced into a digest instead of sent, by cause (rate_limit, schedule)."}, []string{"cause"}),
		digestJobs: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_digest_jobs_total",
			Help: "Digest jobs the dispatcher enqueued, by cause."}, []string{"cause"}),
		hostUnknown: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_host_unknown_total",
			Help: "Notifications coalesced because their integration's destination host was not recorded."}),
		limitsActive: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_rate_limits_active",
			Help: "1 while notification rate limits, host limits and email digest mode are enforced (every member capable), else 0."}),
		hbEnqueued: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_heartbeat_enqueued_total",
			Help: "Heartbeat schedule steps by outcome: enqueued, ahead (nothing new to schedule), stale (the tick was too old), restarted (the schedule began again now), no_destination."},
			[]string{"outcome"}),
	}
	for _, o := range []string{hbEnqueued, hbAhead, hbStale, hbRestarted, hbNoDestination} {
		m.hbEnqueued.WithLabelValues(o)
	}
	if reg == nil {
		return m, nil
	}
	for _, c := range []prometheus.Collector{m.groups, m.sent, m.jobs, m.skipped, m.deferred, m.failed, m.lag, m.pending, m.deferCut, m.cutover, m.hbEnqueued,
		m.coalesced, m.digestJobs, m.hostUnknown, m.limitsActive} {
		if err := reg.Register(c); err != nil {
			return nil, err
		}
	}
	return m, nil
}
