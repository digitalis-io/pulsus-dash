package gateway

import "github.com/go-chi/chi/v5"

// alertingStatusRoute is GET /api/dash/v1/alerting/status (T16-039).
const alertingStatusRoute = "/api/dash/v1/alerting/status"

type statusRoutes struct{ d Deps }

func (a *statusRoutes) mount(r chi.Router) {}
