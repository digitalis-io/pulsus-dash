// Package retention is the per-organisation retention class service (#641): stubs until the
// implementation lands.
package retention

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

var errStub = errors.New("retention: not implemented")

// Service is a stub.
type Service struct {
	db       *store.Db
	logger   *slog.Logger
	batch    int
	jobBatch int
	quota    int
	budget   time.Duration
}

// New is a stub.
func New(db *store.Db, logger *slog.Logger, _ prometheus.Registerer) *Service {
	return &Service{db: db, logger: logger}
}

// Get is a stub.
func (s *Service) Get(context.Context, *core.RequestCtx) ([]core.RetentionPolicy, error) {
	return nil, errStub
}

// Set is a stub.
func (s *Service) Set(context.Context, *core.RequestCtx, core.RetentionDomain, int64) (core.RetentionPolicy, bool, error) {
	return core.RetentionPolicy{}, false, errStub
}

// ConvergeReport is one Converge run.
type ConvergeReport struct {
	Orgs, Pairs, Converged int
	Purged, Moved          int64
}

// Converge is a stub.
func (s *Service) Converge(context.Context) (ConvergeReport, error) { return ConvergeReport{}, errStub }

func (s *Service) round(context.Context, map[core.OrgID]bool) (ConvergeReport, error) {
	return ConvergeReport{}, errStub
}

// RecordHeld is a stub.
func (s *Service) RecordHeld(context.Context, int, int) {}
