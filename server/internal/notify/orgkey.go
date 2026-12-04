package notify

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// EnsureOrgKey provisions an organisation-owned key (stub).
func EnsureOrgKey(_ context.Context, _ *store.Db, _ *secrets.Store, _ core.OrgID, _ string) (uuid.UUID, error) {
	return uuid.Nil, errors.New("notify: not implemented")
}
