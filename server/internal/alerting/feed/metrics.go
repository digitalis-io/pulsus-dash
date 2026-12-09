package feed

import (
	"strconv"

	"github.com/prometheus/client_golang/prometheus"
)

// metrics are the feed's (#640 §4.3): open sockets, the delay from a notice to its delta queued,
// resyncs by reason and closes by code.
type metrics struct {
	sockets prometheus.Gauge
	delta   prometheus.Histogram
	resyncs *prometheus.CounterVec
	closed  *prometheus.CounterVec
}

// The resync reasons.
const (
	resyncListen   = "listen"   // the LISTEN connection (re)opened or dropped a notice
	resyncPruned   = "pruned"   // an ack log page was older than the subscription's cursor
	resyncRule     = "rule"     // a rule of the subscription changed
	resyncOverflow = "overflow" // more keys buffered than bufferMax
	resyncReadFail = "read"     // a catch-up read failed
)

func newMetrics(reg prometheus.Registerer) (*metrics, error) {
	m := &metrics{
		sockets: prometheus.NewGauge(prometheus.GaugeOpts{Name: "dash_alert_feed_sockets", Help: "Open alert feed sockets on this replica."}),
		delta: prometheus.NewHistogram(prometheus.HistogramOpts{Name: "dash_alert_feed_delta_seconds",
			Help:    "Time from an instance change's notice to its delta queued on the subscribed sockets.",
			Buckets: []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5}}),
		resyncs: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alert_feed_resyncs_total",
			Help: "Subscriptions resynced with a fresh snapshot, by reason."}, []string{"reason"}),
		closed: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alert_feed_closed_total",
			Help: "Alert feed sockets closed, by WebSocket close code."}, []string{"code"}),
	}
	if reg == nil {
		return m, nil
	}
	for _, c := range []prometheus.Collector{m.sockets, m.delta, m.resyncs, m.closed} {
		if err := reg.Register(c); err != nil {
			return m, err
		}
	}
	return m, nil
}

func (m *metrics) closedWith(code int) { m.closed.WithLabelValues(strconv.Itoa(code)).Inc() }
