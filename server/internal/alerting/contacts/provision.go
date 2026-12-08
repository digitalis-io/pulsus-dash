package contacts

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// HeartbeatSpec is the deployment heartbeat's receiver (#645 §3.8): its URL and optional bearer
// token, resolved from alerting.heartbeat's references.
type HeartbeatSpec struct{ URL, Token string }

// ProvisionHeartbeat provisions the deployment heartbeat's contact point in tx, the caller's
// fenced transaction of the bootstrap organisation; a nil spec provisions nothing (unconfigured).
func (s *Service) ProvisionHeartbeat(ctx context.Context, tx *store.OrgTx, spec *HeartbeatSpec) (core.DeploymentHeartbeat, string, error) {
	return core.DeploymentPending, "db", errors.New("contacts: heartbeat provisioning not implemented")
}
