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
// instance key "alerting.instance-key"): 32 random bytes, hex as the group key, created on first
// use by EnsureOrgSecret. It returns the secret's ref only, never the value. The delivery worker's
// group key keeps its own path inside the delivery transaction (GroupID); this one is for the read
// routes, before their read-only transaction. A secret-store error (no KEK, an unusable DEK) is
// returned as it is.
func EnsureOrgKey(ctx context.Context, db *store.Db, sec *secrets.Store, org core.OrgID, field string) (uuid.UUID, error) {
	return EnsureOrgSecret(ctx, db, sec, org, OrgSecret{Field: field, New: randomHexKey})
}

// randomHexKey is 32 random bytes, hex-encoded (an organisation key's value).
func randomHexKey() ([]byte, error) {
	var k [32]byte
	if _, err := rand.Read(k[:]); err != nil {
		return nil, fmt.Errorf("notify: organisation key: %w", err)
	}
	v := make([]byte, hex.EncodedLen(len(k)))
	hex.Encode(v, k[:])
	clear(k[:])
	return v, nil
}

// EnsureOrgSecret makes sure the organisation holds the secret f (owner: the organisation's row,
// field f.Field), in its own read-write transaction (EnsureOrgSecretTx). Concurrent first uses on
// several replicas keep one value, audited once.
func EnsureOrgSecret(ctx context.Context, db *store.Db, sec *secrets.Store, org core.OrgID, f OrgSecret) (uuid.UUID, error) {
	var ref uuid.UUID
	err := db.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		ref, err = EnsureOrgSecretTx(ctx, sec, tx, org, f)
		return err
	})
	if err != nil {
		return uuid.Nil, err
	}
	return ref, nil
}

// EnsureOrgSecretTx makes sure the organisation holds the secret f in tx: when the slot is empty
// it seals f.New() and inserts it ON CONFLICT DO NOTHING (secrets.CreateIfAbsent, as the system
// actor), auditing secret.create only when its insert won. It returns the slot's ref, never the
// value. tx must not have appended an audit event yet (secrets.ErrLockOrder).
func EnsureOrgSecretTx(ctx context.Context, sec *secrets.Store, tx *store.OrgTx, org core.OrgID, f OrgSecret) (uuid.UUID, error) {
	owner := secrets.Owner{Table: orgKeyTable, ID: uuid.UUID(org), Field: f.Field}
	row, found, err := tx.SecretByOwner(ctx, owner.Table, owner.ID, owner.Field)
	if err != nil {
		return uuid.Nil, err
	}
	if found {
		return row.ID, nil
	}
	if f.New == nil {
		return uuid.Nil, fmt.Errorf("notify: organisation secret %s has no generator", f.Field)
	}
	v, err := f.New()
	if err != nil {
		return uuid.Nil, err
	}
	ref, _, err := sec.CreateIfAbsent(ctx, tx, core.Actor{Kind: core.ActorSystem}, owner, v)
	return ref, err
}
