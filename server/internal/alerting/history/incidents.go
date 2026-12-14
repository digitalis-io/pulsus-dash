package history

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// errStub marks the #695 stubs (tests first).
var errStub = errors.New("history: incidents not built yet")

// IncidentFacts is one incident as stored, with every member and the redaction policy of the
// snapshot it was read in (#695 §3.2): what Build derives the API's incident from for any R.
type IncidentFacts struct {
	ID         uuid.UUID
	Number     int64
	Status     store.IncidentStatus
	ResolvedBy *uuid.UUID
	AckedAt    *time.Time
	AckedBy    *uuid.UUID
	UnackedAt  *time.Time
	Members    []store.IncidentFactMember
	pol        redact.Policy
}

var _ core.AlertIncidents = (*Service)(nil)

// Rules is the distinct rules of f's members, in member order.
func (f *IncidentFacts) Rules() []uuid.UUID { return nil }

// Build derives the incident from R, the members whose rule keep holds (#695 §3.2); false when R
// is empty (hidden).
func (f *IncidentFacts) Build(keep map[uuid.UUID]bool) (core.AlertIncident, bool, error) {
	return core.AlertIncident{}, false, errStub
}

// Mine reports whether f is the caller's: every incident when all (D12), else one with an R rule
// owned by one of teams.
func (f *IncidentFacts) Mine(keep map[uuid.UUID]bool, all bool, teams []uuid.UUID) bool { return false }

// IncidentFactsByID reads the facts of ids in one READ ONLY snapshot of org.
func (s *Service) IncidentFactsByID(ctx context.Context, org core.OrgID, ids []uuid.UUID) (map[uuid.UUID]*IncidentFacts, error) {
	return nil, errStub
}

// IncidentFactsOpenPage reads one page of org's stored-open incidents below number before, number
// descending, at most 500, in its own snapshot; next is the page's last number, 0 when done.
func (s *Service) IncidentFactsOpenPage(ctx context.Context, org core.OrgID, before int64) ([]*IncidentFacts, int64, error) {
	return nil, 0, errStub
}

// IncidentsOfRule reads one page of org's open incidents with a member of rule, below number
// before, at most 500; next is 0 when done.
func (s *Service) IncidentsOfRule(ctx context.Context, org core.OrgID, rule uuid.UUID, before int64) ([]uuid.UUID, int64, error) {
	return nil, 0, errStub
}

// Incidents implements core.AlertIncidents: a page of the incidents visible to the caller.
func (s *Service) Incidents(ctx context.Context, rc *core.RequestCtx, q core.AlertIncidentQuery) (core.AlertIncidentPage, error) {
	return core.AlertIncidentPage{}, errStub
}

// Incident implements core.AlertIncidents: one incident with its members and lanes.
func (s *Service) Incident(ctx context.Context, rc *core.RequestCtx, id string, readable core.RuleSet, check core.RuleReadFilter) (core.AlertIncidentDetail, error) {
	return core.AlertIncidentDetail{}, errStub
}

// SetIncident implements core.AlertIncidents: ack, unack or resolve.
func (s *Service) SetIncident(ctx context.Context, rc *core.RequestCtx, id string, a core.IncidentAction, readable core.RuleSet,
	check core.RuleReadFilter) (core.AlertIncident, error) {
	return core.AlertIncident{}, errStub
}

// EncodeIncident is an incident's JSON (Incident).
func EncodeIncident(i core.AlertIncident) ([]byte, error) { return nil, errStub }

// EncodeIncidentDetail is an incident detail's JSON (IncidentDetail).
func EncodeIncidentDetail(d core.AlertIncidentDetail) ([]byte, error) { return nil, errStub }
