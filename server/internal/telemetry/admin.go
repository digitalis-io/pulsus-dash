package telemetry

import (
	"net/http"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// MetricsPath is the only path the admin listener serves (T19-018).
const MetricsPath = "/metrics"

// NewRegistry returns the process's metrics registry with the Go runtime and process collectors.
// Every package registers its metrics on it; only the admin listener serves it (T19-018).
func NewRegistry() *prometheus.Registry {
	reg := prometheus.NewRegistry()
	reg.MustRegister(collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}))
	return reg
}

// AdminHandler serves the admin listener (T19-018): GET /metrics answers g in the Prometheus text
// exposition format (or the format the scraper negotiates); HEAD /metrics answers the same headers
// with no body; /metrics with another method is 405 with Allow: GET, HEAD, and every other path
// 404. The public listener never mounts it.
func AdminHandler(g prometheus.Gatherer) http.Handler {
	metrics := promhttp.HandlerFor(g, promhttp.HandlerOpts{})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != MetricsPath {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if r.Method == http.MethodHead {
			w = headWriter{w}
		}
		metrics.ServeHTTP(w, r)
	})
}

// headWriter drops the body of a HEAD answer and keeps its headers.
type headWriter struct{ http.ResponseWriter }

func (h headWriter) Write(b []byte) (int, error) { return len(b), nil }
