package gateway

import (
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// traceTimes are the bounds in time of one trace; zero ones are the defaults. Only tests set them.
type traceTimes struct {
	all, line       time.Duration // the whole request; taking one line
	wait, waitLarge time.Duration // for a place
}

type oneTraceRoutes struct{ q *dataRoutes }

func newOneTraceRoutes(q *dataRoutes) *oneTraceRoutes { return &oneTraceRoutes{q: q} }

func (t *oneTraceRoutes) mount(r chi.Router) {
	r.Get("/api/dash/v1/traces/trace/{id}", t.serveTrace)
}

// serveTrace is GET /api/dash/v1/traces/trace/{id}.
func (t *oneTraceRoutes) serveTrace(w http.ResponseWriter, _ *http.Request) {
	WriteError(w, http.StatusNotImplemented, api.Internal, "not built yet")
}
