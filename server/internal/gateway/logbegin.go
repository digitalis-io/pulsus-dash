package gateway

import (
	"net/http"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

const (
	beginWithin     = 10 * time.Second
	beginReadWithin = 4 * time.Second
	beginReads      = 25
	beginAge        = 6 * time.Hour
	beginAgain      = 10 * time.Minute
	begunOfTenant   = 4 << 20
	begunOfAll      = 16 << 20
)

func (a *analysisRoutes) serveBegin(w http.ResponseWriter, _ *http.Request) {
	WriteError(w, http.StatusNotImplemented, api.Internal, "not yet")
}
