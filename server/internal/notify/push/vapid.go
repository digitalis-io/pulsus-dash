package push

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// VAPIDField is the owner field of the organisation's VAPID key.
const VAPIDField = "alerting.push.vapid"

// PublicKey is the organisation's VAPID public key, creating the key on first use.
func PublicKey(ctx context.Context, db *store.Db, sec *secrets.Store, org core.OrgID) ([]byte, error) {
	return nil, errors.New("push: not implemented")
}
