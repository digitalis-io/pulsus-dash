package gateway

import (
	"net/http"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

const quickRound = 1500 * time.Millisecond

// serveHeldRange is POST /api/dash/v1/traces/held/range. Not yet.
func (a *analysisRoutes) serveHeldRange(w http.ResponseWriter, _ *http.Request) {
	answerJSON(w, api.TraceHeldRangeResponse{Slices: []api.TraceHeldSlice{}, Completeness: toAPI(newLeftOut().c)})
}

func medianOf([]int64, int) int64 { return 0 }
