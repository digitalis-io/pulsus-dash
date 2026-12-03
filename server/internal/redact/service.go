package redact

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// View is an organisation's policy as the API shows it: the canonical document and its version
// (0 and no author without a row).
type View struct {
	Doc       Doc
	Version   int64
	UpdatedAt *time.Time
	UpdatedBy *core.Actor
}

// SaveResult is a save's outcome; Changed is false when the document equals the stored one.
type SaveResult struct {
	View    View
	Changed bool
}

// ConflictError is a save whose If-Match is not the stored version.
type ConflictError struct{ Current View }

func (e *ConflictError) Error() string { return "redaction policy changed since it was read" }

// KV is one key and value of a test run.
type KV struct{ Key, Value string }

// Service reads, saves and tests organisation policies.
type Service struct {
	db     *store.Db
	logger *slog.Logger
}

// NewService returns the policy service over db.
func NewService(db *store.Db, logger *slog.Logger) *Service { return &Service{db: db, logger: logger} }

var errTODO = errors.New("redact: not implemented")

// Get returns the organisation's policy.
func (s *Service) Get(ctx context.Context, rc *core.RequestCtx) (View, error) { return View{}, errTODO }

// Save stores raw as the organisation's policy when ifMatch is the stored version.
func (s *Service) Save(ctx context.Context, rc *core.RequestCtx, ifMatch int64, raw []byte) (SaveResult, error) {
	return SaveResult{}, errTODO
}

// Test applies the saved policy, or draft, to each value.
func (s *Service) Test(ctx context.Context, rc *core.RequestCtx, draft []byte, kv []KV) ([]KV, error) {
	return nil, errTODO
}
