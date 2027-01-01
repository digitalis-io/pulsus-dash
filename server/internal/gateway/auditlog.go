package gateway

import (
	"net/http"
	"net/url"

	"github.com/go-chi/chi/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

type auditRoutes struct{ d Deps }

func (a *auditRoutes) mount(r chi.Router) {
	none := func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, http.StatusOK, api.AuditList{Items: []api.AuditEntry{{}}}) }
	r.Get("/api/dash/v1/audit", none)
	r.Get("/api/dash/v1/audit/{id}", none)
}

func auditQuery(url.Values) (core.AuditFilter, int, *reqError) { return core.AuditFilter{}, 0, nil }
