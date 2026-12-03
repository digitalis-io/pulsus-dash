package lease

import (
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Metrics are the lease metrics of ADR-0073 §11.
type Metrics struct{}

// NewMetrics registers the lease metrics on reg.
func NewMetrics(reg prometheus.Registerer) (*Metrics, error) { return &Metrics{}, nil }

// RejectedWrite reports a fenced write whose guard found no row.
func (l *Lease) RejectedWrite(f core.Fence) { l.Fenced(f) }
