package gateway

import (
	"net/http"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// serveCalls is POST /api/dash/v1/traces/calls. Not yet.
func (a *analysisRoutes) serveCalls(w http.ResponseWriter, _ *http.Request) {
	answerJSON(w, api.TraceCallsResponse{Nodes: []api.TraceCallNode{}, Calls: []api.TraceCall{}, Completeness: toAPI(newLeftOut().c)})
}
