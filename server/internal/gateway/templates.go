package gateway

import (
	"github.com/go-chi/chi/v5"

	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
)

// TemplatePreviews renders the sample notification with overrides (stub: the route arrives in a
// later commit).
type TemplatePreviews interface {
	PreviewTemplates(ctx context.Context, rc *core.RequestCtx, kind string, o core.ContactPointTemplates) (templates.PreviewResult, error)
}

// templateRoutes serves the template preview (stub: not mounted yet).
type templateRoutes struct{ d Deps }

func (a *templateRoutes) mount(chi.Router) {}
