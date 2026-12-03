// Package contacts is the contact-point service (#600). Stub until the implementation lands.
package contacts

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

var errTODO = errors.New("contacts: not implemented")

// hooks are itest hooks; nil in production.
type hooks struct {
	afterLock, beforeCAS, afterCAS, workDone func()
}

// Service implements core.ContactPoints.
type Service struct {
	db     *store.Db
	sec    *secrets.Store
	logger *slog.Logger
	hooks  hooks
}

var _ core.ContactPoints = (*Service)(nil)

// New returns the service.
func New(db *store.Db, sec *secrets.Store, logger *slog.Logger) *Service {
	return &Service{db: db, sec: sec, logger: logger}
}

func (s *Service) ListContactPoints(context.Context, *core.RequestCtx) ([]core.ContactPointSummary, bool, error) {
	return nil, false, errTODO
}

func (s *Service) GetContactPoint(context.Context, *core.RequestCtx, string) (core.ContactPoint, error) {
	return core.ContactPoint{}, errTODO
}

func (s *Service) CreateContactPoint(context.Context, *core.RequestCtx, []byte) (core.ContactPoint, error) {
	return core.ContactPoint{}, errTODO
}

func (s *Service) SaveContactPoint(context.Context, *core.RequestCtx, string, int64, []byte) (core.ContactPointSaveResult, error) {
	return core.ContactPointSaveResult{}, errTODO
}

func (s *Service) DeleteContactPoint(context.Context, *core.RequestCtx, string, int64) error {
	return errTODO
}

func (s *Service) TestIntegration(context.Context, *core.RequestCtx, string, string) (core.ContactPointTest, error) {
	return core.ContactPointTest{}, errTODO
}

// integ is one element of contact_points.integrations; Settings is a decoded JSON tree.
type integ struct {
	UID      string `json:"uid"`
	Kind     string `json:"kind"`
	Disabled bool   `json:"disabled"`
	Settings any    `json:"settings"`
}

// prepared is a body after steps 2 and 3 of a write.
type prepared struct {
	UID          string
	Name         string
	IsDefault    bool
	Delivery     core.ContactPointDelivery
	Integrations []integ
	Inputs       map[string]secrets.Input
}

// prepare decodes and resolves a body. Stub.
func prepare(raw []byte, pathUID string, stored []integ) (*prepared, error) { return nil, errTODO }

// decodeStored decodes stored integrations JSON.
func decodeStored(raw []byte) ([]integ, error) {
	var out []integ
	return out, json.Unmarshal(raw, &out)
}

// pointerGet reads the node at an RFC 6901 pointer. Stub.
func pointerGet(tree any, p string) (any, bool) { return nil, false }
