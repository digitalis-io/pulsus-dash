// Package rules is the alert rule store (#524 Part A). Stub.
package rules

import (
	"context"
	"errors"
	"log/slog"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

var errStub = errors.New("rules: not implemented")

// Service implements core.AlertRules. Stub.
type Service struct {
	db    *store.Db
	scope RuleScope
}

var _ core.AlertRules = (*Service)(nil)

// New is a stub.
func New(db *store.Db, logger *slog.Logger) *Service { return NewWithScope(db, logger, ScopeGate{}) }

// NewWithScope is a stub.
func NewWithScope(db *store.Db, _ *slog.Logger, s RuleScope) *Service {
	return &Service{db: db, scope: s}
}

func (s *Service) ListRules(context.Context, *core.RequestCtx, core.RuleFilter) ([]core.RuleSummary, *core.RuleCursor, core.RuleFacets, error) {
	return nil, nil, core.RuleFacets{}, errStub
}
func (s *Service) GetRule(context.Context, *core.RequestCtx, string) (core.AlertRule, error) {
	return core.AlertRule{}, errStub
}
func (s *Service) CreateRule(context.Context, *core.RequestCtx, []byte) (core.AlertRule, error) {
	return core.AlertRule{}, errStub
}
func (s *Service) SaveRule(context.Context, *core.RequestCtx, string, int64, []byte) (core.RuleSaveResult, error) {
	return core.RuleSaveResult{}, errStub
}
func (s *Service) DeleteRule(context.Context, *core.RequestCtx, string, int64) error { return errStub }
func (s *Service) ListVersions(context.Context, *core.RequestCtx, string, int64, int) ([]core.RuleVersionInfo, error) {
	return nil, errStub
}
func (s *Service) GetVersion(context.Context, *core.RequestCtx, string, int64) (core.RuleVersion, error) {
	return core.RuleVersion{}, errStub
}
