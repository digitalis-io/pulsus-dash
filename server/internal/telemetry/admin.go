package telemetry

import (
	"net/http"

	"github.com/prometheus/client_golang/prometheus"
)

// NewRegistry returns the process's metrics registry (T19-018).
func NewRegistry() *prometheus.Registry { return prometheus.NewRegistry() }

// AdminHandler serves the admin listener (T19-018).
func AdminHandler(g prometheus.Gatherer) http.Handler { return http.NotFoundHandler() }
