package notify

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// orgKeyTable is the owner table of an organisation-owned key: its owner row is the organisation.
const orgKeyTable = "orgs"

// EnsureOrgKey makes sure the organisation holds a key in field (#576 §4.1: the history routes'
// instance key "alerting.instance-key"), in its own read-write transaction: when the slot is
// empty it seals 32 random bytes (hex, as the group key) and inserts them ON CONFLICT DO NOTHING,
// auditing secret.create only when its insert won, so concurrent first uses on several replicas
// keep one key. It returns the secret's ref only, never the value. The delivery worker's group key
// keeps its own path inside the delivery transaction (GroupID); this one is for the read routes,
// before their read-only transaction. A secret-store error (no KEK, an unusable DEK) is returned
// as it is.
func EnsureOrgKey(ctx context.Context, db *store.Db, sec *secrets.Store, org core.OrgID, field string) (uuid.UUID, error) {
	owner := secrets.Owner{Table: orgKeyTable, ID: uuid.UUID(org), Field: field}
	var ref uuid.UUID
	err := db.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		row, found, err := tx.SecretByOwner(ctx, owner.Table, owner.ID, owner.Field)
		if err != nil {
			return err
		}
		if found {
			ref = row.ID
			return nil
		}
		var k [32]byte
		if _, err := rand.Read(k[:]); err != nil {
			return fmt.Errorf("notify: organisation key: %w", err)
		}
		v := make([]byte, hex.EncodedLen(len(k)))
		hex.Encode(v, k[:])
		clear(k[:])
		ref, _, err = sec.CreateIfAbsent(ctx, tx, core.Actor{Kind: core.ActorSystem}, owner, v)
		return err
	})
	if err != nil {
		return uuid.Nil, err
	}
	return ref, nil
}

// EnsureOrgSecret makes sure the organisation holds the secret f, in its own transaction.
func EnsureOrgSecret(ctx context.Context, db *store.Db, sec *secrets.Store, org core.OrgID, f OrgSecret) (uuid.UUID, error) {
	return uuid.Nil, fmt.Errorf("notify: not implemented")
}

// EnsureOrgSecretTx makes sure the organisation holds the secret f, in tx.
func EnsureOrgSecretTx(ctx context.Context, sec *secrets.Store, tx *store.OrgTx, org core.OrgID, f OrgSecret) (uuid.UUID, error) {
	return uuid.Nil, fmt.Errorf("notify: not implemented")
}
