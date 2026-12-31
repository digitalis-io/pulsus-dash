// Package silenceapi is the API of silences.
package silenceapi

import (
	"log/slog"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Options configure a Service.
type Options struct {
	DB      *store.Db
	History *history.Service
	Authz   core.Authorizer
	Logger  *slog.Logger
}

// Service is the API's service.
type Service struct{ o Options }

// New returns the service.
func New(o Options) *Service { return &Service{o: o} }
