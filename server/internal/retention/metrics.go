package retention

import (
	"github.com/prometheus/client_golang/prometheus"
)

// Metrics are the retention gauges (plan #641 §4.6, T19 §4.10): this replica's last alerting
// maintenance's held and busy leaves, and the age of the oldest unconverged policy change.
type Metrics struct {
	held       prometheus.Gauge
	busy       prometheus.Gauge
	pendingAge prometheus.Gauge
	auditHeld  prometheus.Gauge
}

// newMetrics builds the gauges and registers them on reg (nil: unregistered).
func newMetrics(reg prometheus.Registerer) (*Metrics, error) {
	m := &Metrics{
		held: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_retention_held_leaves",
			Help: "Expired alerting leaves this replica's last maintenance kept because an organisation of another retention class still has rows in them."}),
		busy: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_retention_busy_leaves",
			Help: "Expired alerting leaves this replica's last maintenance could not lock within 5 s; retried on the next run."}),
		pendingAge: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_retention_pending_age_seconds",
			Help: "Seconds since the oldest retention policy change whose rows are not yet converged (0 when none)."}),
		auditHeld: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_retention_audit_held_months",
			Help: "Expired months of the audit log that this replica's last maintenance kept because the database's clock may have jumped."}),
	}
	if reg != nil {
		for _, c := range []prometheus.Collector{m.held, m.busy, m.pendingAge, m.auditHeld} {
			if err := reg.Register(c); err != nil {
				return m, err
			}
		}
	}
	return m, nil
}
