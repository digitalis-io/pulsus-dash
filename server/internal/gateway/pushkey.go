package gateway

import "github.com/go-chi/chi/v5"

// pushKeyRoute is GET /api/dash/v1/alerting/push/vapid-key (#662).
const pushKeyRoute = "/api/dash/v1/alerting/push/vapid-key"

// pushKeyRoutes serves the organisation's VAPID public key over Deps.PushKey.
type pushKeyRoutes struct{ d Deps }

func (a *pushKeyRoutes) mount(_ chi.Router) {}
