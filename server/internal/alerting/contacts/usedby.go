package contacts

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// UsedBy is the contact point's blast radius (#635 §3.4) as the caller may see it.
func (s *Service) UsedBy(ctx context.Context, rc *core.RequestCtx, uid string) (policy.UsedBy, error) {
	return policy.UsedBy{}, nil
}

// WithAuthz sets the authoriser used-by and delete read the caller's rule scope from (nil: Local).
func (s *Service) WithAuthz(a core.Authorizer) *Service {
	s.authz = a
	return s
}
