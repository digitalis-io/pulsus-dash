package notify

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The organisation's group key (#572): 32 random bytes, stored hex-encoded in the secret store as
// an organisation-owned secret (owner "orgs", the organisation's id, field "notify.group-key"),
// sealed under the organisation's DEK. It keys the HMAC that integrations send instead of the
// internal group key. It is created on first use and not rotated here (#603).
const (
	groupKeyTable = "orgs"
	groupKeyField = "notify.group-key"
)

// groupLockKey is the transaction-scoped advisory lock that serialises the key's first use in an
// organisation: the first 8 bytes of SHA-256("pulsus-dash group key v1\0" ‖ org).
func groupLockKey(org core.OrgID) int64 {
	h := sha256.New()
	h.Write([]byte("pulsus-dash group key v1\x00"))
	h.Write(org[:])
	return int64(binary.BigEndian.Uint64(h.Sum(nil)[:8])) // #nosec G115 -- a lock key, any bit pattern
}

// GroupID returns the lowercase hex HMAC-SHA256 of internal (a notification's group key) under
// the organisation's group key, creating the key on first use. Under the organisation's lock it
// reads the key's row and inserts it only when absent, so concurrent first uses agree on one key.
// The key's value is read only inside Use. A secret-store error is returned as it is (the worker
// fails closed on it, like on the integration's secrets).
func GroupID(ctx context.Context, sec *secrets.Store, tx *store.OrgTx, internal string) (string, error) {
	org := tx.OrgID()
	owner := secrets.Owner{Table: groupKeyTable, ID: uuid.UUID(org), Field: groupKeyField}
	if err := tx.LockSecretSlot(ctx, groupLockKey(org)); err != nil {
		return "", err
	}
	row, found, err := tx.SecretByOwner(ctx, groupKeyTable, owner.ID, groupKeyField)
	if err != nil {
		return "", err
	}
	ref := row.ID
	if !found {
		if ref, err = createGroupKey(ctx, sec, tx, owner); err != nil {
			return "", err
		}
	}
	p, err := sec.GetForUse(ctx, tx, ref, owner)
	if err != nil {
		return "", err
	}
	var out string
	err = p.Use(func(b []byte) error {
		key := make([]byte, hex.DecodedLen(len(b)))
		defer clear(key)
		if _, err := hex.Decode(key, b); err != nil || len(key) != 32 {
			return errBadGroupKey
		}
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte(internal))
		out = hex.EncodeToString(mac.Sum(nil))
		return nil
	})
	if err != nil {
		return "", errBadGroupKey
	}
	return out, nil
}

// errBadGroupKey is a stored group key that does not decode to 32 bytes.
var errBadGroupKey = errors.New("notify: the organisation's group key is not usable")

// createGroupKey seals 32 random bytes as the organisation's group key, as the system actor (the
// secret store audits the write). The caller holds the organisation's group-key lock.
func createGroupKey(ctx context.Context, sec *secrets.Store, tx *store.OrgTx, owner secrets.Owner) (uuid.UUID, error) {
	var k [32]byte
	if _, err := rand.Read(k[:]); err != nil {
		return uuid.Nil, fmt.Errorf("notify: group key: %w", err)
	}
	raw, err := json.Marshal(map[string]string{"value": hex.EncodeToString(k[:])})
	clear(k[:])
	if err != nil {
		return uuid.Nil, fmt.Errorf("notify: group key: %w", err)
	}
	var in secrets.Input
	err = json.Unmarshal(raw, &in)
	clear(raw)
	if err != nil {
		return uuid.Nil, fmt.Errorf("notify: group key: %w", err)
	}
	refs, err := sec.ApplyAll(ctx, tx, core.Actor{Kind: core.ActorSystem}, secrets.OwnerRow{Table: owner.Table, ID: owner.ID},
		map[string]secrets.Input{owner.Field: in})
	if err != nil {
		return uuid.Nil, err
	}
	ref, ok := refs[owner.Field]
	if !ok {
		return uuid.Nil, errBadGroupKey
	}
	return ref, nil
}
