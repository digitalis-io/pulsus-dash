package policy

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Options configure a Service.
type Options struct {
	DB     *store.Db
	Clock  func() time.Time
	Logger *slog.Logger
	// BeforeCommit runs inside a save's transaction after its writes (an itest hook; nil in
	// production). An error rolls the save back.
	BeforeCommit func(ctx context.Context) error
}

// Service is the notification policy API's service (§3.4).
type Service struct{ o Options }

// NewService returns the service over o.DB.
func NewService(o Options) *Service { return &Service{o: o} }

// View is a policy version as the API shows it: version 0 is the built-in interim route.
type View struct {
	Tree      Tree
	Version   int64
	Routed    int64
	UpdatedAt *time.Time
	UpdatedBy *core.Actor
	BuiltIn   bool
}

// SaveResult is a save's outcome: the head, and whether a version was written.
type SaveResult struct {
	View    View
	Changed bool
}

// ValidationError is a refused tree.
type ValidationError struct{ Fields []FieldError }

func (e *ValidationError) Error() string { return "policy: invalid tree" }

// ConflictError is a save whose If-Match is not the head: Current is the head.
type ConflictError struct{ Current View }

func (e *ConflictError) Error() string { return "policy: the policy changed since it was read" }

// errTODO is the stub's error.
var errTODO = errors.New("policy: not implemented")

// Get is the head policy.
func (s *Service) Get(ctx context.Context, rc *core.RequestCtx) (View, error) { return View{}, errTODO }

// Save writes raw as the next version when ifMatch is the head (§3.4).
func (s *Service) Save(ctx context.Context, rc *core.RequestCtx, ifMatch int64, raw []byte) (SaveResult, error) {
	return SaveResult{}, errTODO
}

// SimRequest is a simulation: labels, the version ("routed", the default, or "head") or a draft.
type SimRequest struct {
	Labels  map[string]string
	Version string
	Draft   []byte
}

// SimReceiver is a match's receiver: its reference, the contact point it names now, or Missing.
type SimReceiver struct {
	Ref     string
	UID     *string
	Name    *string
	Missing bool
}

// SimMatch is one match of a simulation.
type SimMatch struct {
	RouteID     string
	RoutePath   []string
	Name        string
	Receiver    SimReceiver
	GroupBy     []string
	GroupLabels map[string]string
	GroupKey    *string
	Timing      Timing
}

// SimResult is a simulation's answer.
type SimResult struct {
	Version int64
	Matches []SimMatch
	Trace   []Step
}

// Simulate routes labels through a version or a draft (§3.4).
func (s *Service) Simulate(ctx context.Context, rc *core.RequestCtx, req SimRequest) (SimResult, error) {
	return SimResult{}, errTODO
}
