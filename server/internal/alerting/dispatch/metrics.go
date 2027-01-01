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
	// The chunked cut's (#635 §4.4): the chunks committed, and how long the organisation in a cut
	// has been frozen (0 when none).
	chunks prometheus.Counter
	frozen prometheus.Gauge
	// The heartbeat's schedule steps by outcome (#645 §3.6).
	hbEnqueued *prometheus.CounterVec
	// The rate limits' (#633): coalesced notifications and digest jobs by cause, notifications
	// coalesced for an unknown host, and whether the limits are active.
	coalesced    *prometheus.CounterVec
	digestJobs   *prometheus.CounterVec
	hostUnknown  prometheus.Counter
	limitsActive prometheus.Gauge
	// Incident routing's (#694 §3.5): episodes placed at an incident node in their rule's fallback
	// group, by reason, and the ingest gate's waits for the grouper.
	incFallback *prometheus.CounterVec
	incHold     prometheus.Histogram
	// Owner-of-origin routing's (#703): the receiver each owner deadline used, by source, and the
	// ownership views not available, by reason.
	ownerReceiver    *prometheus.CounterVec
	ownerUnavailable *prometheus.CounterVec
	// The silences' (ADR-0098): the active ones, those of them that this release can't read, how late the oldest look is, the alerts that nobody
	// is told of now, those told after a silence, and what failed: the reads of the silences at a deadline or a look, and the marks.
	active         prometheus.Gauge
	unreadable     prometheus.Gauge
	lookOverdue    prometheus.Gauge
	muted          *prometheus.GaugeVec
	unmuted        prometheus.Counter
	silencesFailed prometheus.Counter
	marksFailed    prometheus.Counter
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
		chunks: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_policy_cutover_chunks_total",
			Help: "Chunks of chunked policy switches committed (#635)."}),
		frozen: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_policy_cut_frozen_seconds",
			Help: "How long the organisation in a chunked policy switch has been frozen since its boundary (0 when none)."}),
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
		incFallback: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_incident_route_fallback_total",
			Help: "Episodes placed at an incident route in their rule's fallback group, by reason: no_incident (the alert is in no incident), hold_expired (the incident grouper did not group it within the hold)."},
			[]string{"reason"}),
		incHold: prometheus.NewHistogram(prometheus.HistogramOpts{Name: "dash_alerting_incident_route_hold_seconds",
			Help:    "How long the ingest of an organisation with an incident route waited for the incident grouper, per wait.",
			Buckets: []float64{0.5, 1, 2.5, 5, 10, 30, 60, 120, 150, 300}}),
		ownerReceiver: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_owner_receiver_total",
			Help: "Owner-of-origin deadlines by the source of their receiver: origin, alert_entity, frozen (the entity fixed at the first page), route (the route's receiver) or kept (the recorded receiver, the ownership view being unavailable)."},
			[]string{"source"}),
		ownerUnavailable: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_owner_view_unavailable_total",
			Help: "Ownership views not available to an owner-of-origin pass, by reason: error, timeout, busy (the previous call has not returned)."},
			[]string{"reason"}),
		active: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_silences_active",
			Help: "Silences in effect now, without those that this release cannot read."}),
		muted: prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: "dash_alerting_muted_alerts",
			Help: "Alerts that nobody is told of now, by what holds them back (silence)."}, []string{"by"}),
		unmuted: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_unmuted_total",
			Help: "Alerts told, for the first time or again, after a silence held them back."}),
		silencesFailed: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_silence_read_failed_total",
			Help: "Decisions put off because the silences could not be read."}),
		marksFailed: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_silence_marks_failed_total",
			Help: "Failed attempts to write which alerts are silenced, as people see it. No message depends on it."}),
		unreadable: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_silences_unreadable",
			Help: "Active silences that this release cannot read: they mute nothing, their alerts are sent."}),
		lookOverdue: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_look_overdue_seconds",
			Help: "How late the oldest look at a group with a muted alert is (0 when none is due)."}),
	}
	for _, o := range []string{hbEnqueued, hbAhead, hbStale, hbRestarted, hbNoDestination} {
		m.hbEnqueued.WithLabelValues(o)
	}
	for _, r := range []string{fallbackNoIncident, fallbackHoldExpired} {
		m.incFallback.WithLabelValues(r)
	}
	m.muted.WithLabelValues("silence")
	if reg == nil {
		return m, nil
	}
	for _, c := range []prometheus.Collector{m.groups, m.sent, m.jobs, m.skipped, m.deferred, m.failed, m.lag, m.pending, m.deferCut, m.cutover, m.chunks, m.frozen, m.hbEnqueued,
		m.coalesced, m.digestJobs, m.hostUnknown, m.limitsActive, m.incFallback, m.incHold,
		m.ownerReceiver, m.ownerUnavailable, m.active, m.unreadable, m.lookOverdue, m.muted, m.unmuted, m.silencesFailed, m.marksFailed} {
		if err := reg.Register(c); err != nil {
			return nil, err
		}
	}
	return m, nil
}
