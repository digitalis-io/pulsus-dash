//go:build itest

package history

import (
	"time"

	"github.com/google/uuid"
)

// Itest access to the service's seams; compiled only with -tags itest.

// SetNow replaces the service's clock.
func SetNow(s *Service, now func() time.Time) { s.now = now }

// SetAfterPolicy installs a hook run between the policy read and the page query.
func SetAfterPolicy(s *Service, fn func()) { s.afterPolicy = fn }

// SetAfterAckWrite installs a hook run after an ack's instance write, the row still locked.
func SetAfterAckWrite(s *Service, fn func()) { s.afterAckWrite = fn }

// SetStateAtCap replaces the state-at window scan's row cap.
func SetStateAtCap(s *Service, n int) { s.stateAtCap = n }

// SetStateAtHook installs a hook told the statement name and the rule ids of each state-at
// statement that reads rule rows (RuleEvalGaps, window, StateAtOpening).
func SetStateAtHook(s *Service, fn func(stmt string, rules []uuid.UUID)) { s.stateAtHook = fn }

// SetIncidentPage replaces the incident snapshot's page size (#695; 0: 500).
func SetIncidentPage(s *Service, n int) { s.incidentPage = n }
