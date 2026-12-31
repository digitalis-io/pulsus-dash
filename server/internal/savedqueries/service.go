// Package savedqueries is the saved queries service (SRF-083, T11-028). Not built yet.
package savedqueries

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

var errNotBuilt = errors.New("savedqueries: not built yet")

// Service implements core.SavedQueries over the store.
type Service struct{}

// New returns the service over db.
func New(*store.Db, core.Authorizer) *Service { return &Service{} }

// List implements core.SavedQueries.
func (s *Service) List(context.Context, *core.RequestCtx, string) (core.SavedQueryList, error) {
	return core.SavedQueryList{}, errNotBuilt
}

// Get implements core.SavedQueries.
func (s *Service) Get(context.Context, *core.RequestCtx, string) (core.SavedQuery, error) {
	return core.SavedQuery{}, errNotBuilt
}

// Create implements core.SavedQueries.
func (s *Service) Create(context.Context, *core.RequestCtx, core.SavedQueryNew) (core.SavedQuery, error) {
	return core.SavedQuery{}, errNotBuilt
}

// Update implements core.SavedQueries.
func (s *Service) Update(context.Context, *core.RequestCtx, string, int64, core.SavedQueryChange) (core.SavedQuery, bool, error) {
	return core.SavedQuery{}, false, errNotBuilt
}

// Delete implements core.SavedQueries.
func (s *Service) Delete(context.Context, *core.RequestCtx, string, int64) error { return errNotBuilt }
