package gateway

import (
	"net/http"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// serveTraceqlRange is POST /api/dash/v1/query/traceql/range. Not built yet.
func (q *dataRoutes) serveTraceqlRange(w http.ResponseWriter, _ *http.Request) {
	WriteError(w, http.StatusInternalServerError, api.Internal, "not built yet")
}
