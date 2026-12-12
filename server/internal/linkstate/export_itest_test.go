//go:build itest

package linkstate

import "github.com/digitalis-io/pulsus-dash/server/internal/core"

// SetBeforeEval sets the hook each evaluation's transaction runs first; an error fails it (tests
// only, #579).
func (s *Sweeper) SetBeforeEval(fn func(org core.OrgID, uid string) error) { s.beforeEval = fn }
