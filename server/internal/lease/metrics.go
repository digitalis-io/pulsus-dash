package lease

import (
	"fmt"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Metrics are the lease metrics of ADR-0073 §11, served on the admin listener (T19-018). A nil
// *Metrics records nothing.
type Metrics struct {
	leader   prometheus.Gauge
	fencing  prometheus.Gauge
	changes  *prometheus.CounterVec
	renew    prometheus.Histogram
	rejected prometheus.Counter
	offset   prometheus.Gauge
}

// allReasons are the leadership change reasons, each exported from zero.
var allReasons = []Reason{ReasonAcquired, ReasonLost, ReasonReleased, ReasonFenced, ReasonYielded, ReasonRefused}

// NewMetrics returns the lease metrics, registered on reg (none when reg is nil).
func NewMetrics(reg prometheus.Registerer) (*Metrics, error) {
	m := &Metrics{
		leader: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_leader",
			Help: "1 while this process holds the alerting leader lease, else 0."}),
		fencing: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_lease_fencing",
			Help: "The fencing token of this process's term while it leads, else 0."}),
		changes: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_leader_changes_total",
			Help: "Leadership changes of this process by reason: acquired, or why a term ended."}, []string{"reason"}),
		renew: prometheus.NewHistogram(prometheus.HistogramOpts{Name: "dash_alerting_lease_renew_seconds",
			Help:    "Duration of lease renewals, failed ones included.",
			Buckets: []float64{.005, .01, .025, .05, .1, .25, .5, 1, 2, 5}}),
		rejected: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_fenced_writes_rejected_total",
			Help: "Fenced writes whose lease guard found another holder or a newer token."}),
		offset: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alerting_clock_offset_seconds",
			Help: "Offset of the Postgres clock from this process's wall clock."}),
	}
	for _, r := range allReasons {
		m.changes.WithLabelValues(string(r))
	}
	if reg == nil {
		return m, nil
	}
	for _, c := range []prometheus.Collector{m.leader, m.fencing, m.changes, m.renew, m.rejected, m.offset} {
		if err := reg.Register(c); err != nil {
			return nil, fmt.Errorf("lease metrics: %w", err)
		}
	}
	return m, nil
}

// changed counts a term beginning (ReasonAcquired) or ending with r.
func (m *Metrics) changed(r Reason) {
	if m != nil {
		m.changes.WithLabelValues(string(r)).Inc()
	}
}

// leading sets the leader gauges for a term with token. It and notLeading run under the lease's
// mutex, in the critical section that installs or clears the term, so a concurrent end can never
// be overwritten by a late start (code review #580 r1).
func (m *Metrics) leading(token int64) {
	if m == nil {
		return
	}
	m.leader.Set(1)
	m.fencing.Set(float64(token))
}

// notLeading zeroes the leader gauges (under the lease's mutex).
func (m *Metrics) notLeading() {
	if m == nil {
		return
	}
	m.leader.Set(0)
	m.fencing.Set(0)
}

func (m *Metrics) renewed(d time.Duration) {
	if m != nil {
		m.renew.Observe(d.Seconds())
	}
}

func (m *Metrics) clockOffset(d time.Duration) {
	if m != nil {
		m.offset.Set(d.Seconds())
	}
}

// RejectedWrite reports a fenced write whose guard found no row (leader.Writer): it counts
// dash_alerting_fenced_writes_rejected_total and steps the term down as Fenced does.
func (l *Lease) RejectedWrite(f core.Fence) {
	if m := l.o.Metrics; m != nil {
		m.rejected.Inc()
	}
	l.Fenced(f)
}
