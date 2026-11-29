package gateway

import "net/http"

// servePatterns is POST /api/dash/v1/query/logql/patterns (T26-042).
func (q *dataRoutes) servePatterns(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusNotImplemented)
}
