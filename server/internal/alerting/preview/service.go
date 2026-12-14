// Package preview is the notification preview (#709): not yet implemented.
package preview

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Options configure a Service.
type Options struct {
	DB            *store.Db
	Secrets       *secrets.Store
	Templates     notify.Renderer
	Redaction     redact.Loader
	Policies      *policy.Service
	PublicURL     string
	Now           func() time.Time
	Logger        *slog.Logger
	AfterSimulate func()
}

// Service renders previews.
type Service struct{ o Options }

// New returns a Service.
func New(o Options) (*Service, error) { return &Service{o: o}, nil }

// PreviewNotification is not yet implemented.
func (s *Service) PreviewNotification(context.Context, *core.RequestCtx, core.AlertPreviewInput) (core.AlertPreview, error) {
	return core.AlertPreview{}, errors.New("preview: not implemented")
}
