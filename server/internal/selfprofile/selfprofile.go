// Package selfprofile is not built yet.
package selfprofile

import (
	"context"
	"log/slog"
	"time"

	"github.com/prometheus/client_golang/prometheus"
)

const blockNames = "{}"

// Options say where the profiles go and what they are called.
type Options struct {
	URL, Tenant, Database, Credentials, Version, Node string
	Interval                                          time.Duration
	Logger                                            *slog.Logger
	Registerer                                        prometheus.Registerer
}

// Profiler is not built yet.
type Profiler struct{ done *prometheus.CounterVec }

var kinds = []struct {
	name string
	grow func(valueType) bool
}{{"heap", nil}}

// New is not built yet.
func New(Options) (*Profiler, error) {
	return &Profiler{done: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "x"}, []string{"kind", "result"})}, nil
}

// Run is not built yet.
func (p *Profiler) Run(context.Context) {}

type cpuWatch struct{}

func startCPU() *cpuWatch { return &cpuWatch{} }
func (*cpuWatch) stop()   {}

func (p *Profiler) round(context.Context, *cpuWatch, time.Duration) {}
