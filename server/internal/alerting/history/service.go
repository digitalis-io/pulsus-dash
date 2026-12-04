// Package history is the read side of the alert state and history API (#576 part A, T16 §5.1).
package history

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

var errStub = errors.New("history: not implemented")

// Service implements core.AlertHistory.
type Service struct {
	db          *store.Db
	pol         redact.Loader
	sec         *secrets.Store
	now         func() time.Time
	afterPolicy func()
}

var _ core.AlertHistory = (*Service)(nil)

// New returns the service.
func New(db *store.Db, pol redact.Loader, sec *secrets.Store) *Service {
	return &Service{db: db, pol: pol, sec: sec, now: time.Now}
}

// Instances implements core.AlertHistory.
func (s *Service) Instances(context.Context, *core.RequestCtx, core.InstanceQuery) (core.InstancePage, error) {
	return core.InstancePage{}, errStub
}

// Instance implements core.AlertHistory.
func (s *Service) Instance(context.Context, *core.RequestCtx, string, string) (core.AlertInstance, error) {
	return core.AlertInstance{}, errStub
}

// Transitions implements core.AlertHistory.
func (s *Service) Transitions(context.Context, *core.RequestCtx, core.HistoryQuery) (core.TransitionPage, error) {
	return core.TransitionPage{}, errStub
}

// Notifications implements core.AlertHistory.
func (s *Service) Notifications(context.Context, *core.RequestCtx, core.HistoryQuery) (core.NotificationPage, error) {
	return core.NotificationPage{}, errStub
}

// Attempts implements core.AlertHistory.
func (s *Service) Attempts(context.Context, *core.RequestCtx, uuid.UUID, string, int) (core.AttemptPage, error) {
	return core.AttemptPage{}, errStub
}
