package notify

import (
	"errors"

	"github.com/prometheus/client_golang/prometheus"
)

// metrics are the delivery engine's metrics (plan #572 §4, ADR-0073 §11). The job backlog gauges
// are internal/alerting/backlog's, measured on every process (#580).
type metrics struct {
	attempts      *prometheus.CounterVec
	duration      *prometheus.HistogramVec
	inFlight      prometheus.Gauge
	claimsExpired *prometheus.CounterVec
	// sendHeld counts attempts held for a send token (#633), by integration kind.
	sendHeld *prometheus.CounterVec
	// finaliseExtended counts finalises after a send that took more than the old flat 5 s and
	// decided the job under their claim, with a deadline within it (#716).
	finaliseExtended prometheus.Counter
	// superseded counts owner work refused at the send gate (#703): a job, or a digest member
	// dropped at the freeze.
	superseded *prometheus.CounterVec
	// newLookupFailed counts lookups of a message's new alerts that failed or timed out (#783): the
	// message went out without marks.
	newLookupFailed prometheus.Counter
}

func newMetrics(reg prometheus.Registerer) (*metrics, error) {
	m := &metrics{
		attempts: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_delivery_attempts_total",
			Help: "Delivery attempts and decisions by integration kind and outcome."}, []string{"integration", "outcome"}),
		duration: prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "dash_alerting_delivery_duration_seconds",
			Help:    "Duration of delivery sends.",
			Buckets: []float64{0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30}}, []string{"integration"}),
		inFlight: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_delivery_in_flight",
			Help: "Sends in flight in this process."}),
		claimsExpired: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_delivery_claims_expired_total",
			Help: "Claims taken over after they expired, by whether a send had started."}, []string{"marked"}),
		sendHeld: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_send_held_total",
			Help: "Delivery attempts held until the send log's next token (rate limits), by integration kind."}, []string{"kind"}),
		finaliseExtended: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_delivery_finalise_extended_total",
			Help: "Finalises after a send that took more than 5 s and decided the job within its claim (each a lost resend avoided)."}),
		superseded: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_delivery_superseded_total",
			Help: "Work refused at the send gate, by kind: job or digest_member (an owner-of-origin owner changed; a member dropped at the digest's freeze), or newer (an ordered job a newer notification of its lane superseded)."},
			[]string{"kind"}),
		newLookupFailed: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_new_lookup_failed_total",
			Help: "Lookups of which alerts are new to the receiver that failed or took over 1 s (each message was sent without the marks)."}),
	}
	for _, k := range []string{supersededJob, supersededMember, supersededNewer} {
		m.superseded.WithLabelValues(k)
	}
	if reg == nil {
		return m, nil
	}
	for _, c := range []prometheus.Collector{m.attempts, m.duration, m.inFlight, m.claimsExpired, m.sendHeld, m.finaliseExtended, m.superseded, m.newLookupFailed} {
		if err := reg.Register(c); err != nil {
			return nil, err
		}
	}
	return m, nil
}

// EgressDenied registers dash_egress_denied_total{reason} on reg and returns the function that
// counts a denial (egress.Options.Denied).
func EgressDenied(reg prometheus.Registerer) (func(reason string), error) {
	c := prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_egress_denied_total",
		Help: "Outbound requests the egress policy refused, by reason."}, []string{"reason"})
	if reg != nil {
		if err := reg.Register(c); err != nil {
			var are prometheus.AlreadyRegisteredError
			if !errors.As(err, &are) {
				return nil, err
			}
			ec, ok := are.ExistingCollector.(*prometheus.CounterVec)
			if !ok {
				return nil, err
			}
			c = ec
		}
	}
	return func(reason string) { c.WithLabelValues(reason).Inc() }, nil
}
