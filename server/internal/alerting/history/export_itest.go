//go:build itest

package history

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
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

// JITOff reports whether a history read of rc's organisation runs with just-in-time compilation off.
func JITOff(ctx context.Context, s *Service, rc *core.RequestCtx) (bool, error) {
	var n int64
	err := s.read(ctx, rc, func(ctx context.Context, rd *reader) error {
		var err error
		n, err = rd.tx.QueryIntForTest(ctx, "SELECT (current_setting('jit') = 'off')::int::bigint")
		return err
	})
	return n == 1, err
}
