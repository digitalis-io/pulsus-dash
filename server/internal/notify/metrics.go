package notify

import (
	"errors"

	"github.com/prometheus/client_golang/prometheus"
)

// metrics are the delivery engine's metrics (plan #572 §4, ADR-0073 §11).
type metrics struct {
	attempts      *prometheus.CounterVec
	duration      *prometheus.HistogramVec
	pending       prometheus.Gauge
	oldestDue     prometheus.Gauge
	inFlight      prometheus.Gauge
	claimsExpired *prometheus.CounterVec
}

func newMetrics(reg prometheus.Registerer) (*metrics, error) {
	m := &metrics{
		attempts: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_delivery_attempts_total",
			Help: "Delivery attempts and decisions by integration kind and outcome."}, []string{"integration", "outcome"}),
		duration: prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "dash_alerting_delivery_duration_seconds",
			Help:    "Duration of delivery sends.",
			Buckets: []float64{0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30}}, []string{"integration"}),
		pending: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_delivery_jobs_pending",
			Help: "Delivery jobs not yet finished, over every organisation."}),
		oldestDue: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_delivery_oldest_due_seconds",
			Help: "Age of the oldest due pending delivery job."}),
		inFlight: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_delivery_in_flight",
			Help: "Sends in flight in this process."}),
		claimsExpired: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_delivery_claims_expired_total",
			Help: "Claims taken over after they expired, by whether a send had started."}, []string{"marked"}),
	}
	if reg == nil {
		return m, nil
	}
	for _, c := range []prometheus.Collector{m.attempts, m.duration, m.pending, m.oldestDue, m.inFlight, m.claimsExpired} {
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
