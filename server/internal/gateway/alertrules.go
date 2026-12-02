package gateway

import "github.com/go-chi/chi/v5"

// ruleRoutes serves the alert rule routes. Stub.
type ruleRoutes struct{ d Deps }

func (a *ruleRoutes) mount(chi.Router) {}
