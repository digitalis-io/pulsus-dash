package push

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sync"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webpush"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// VAPIDField is the owner field of the organisation's VAPID key (#662, T18 §4.8): an
// organisation-owned secret (owner {orgs, <org>, alerting.push.vapid}) holding the hex of its
// 32-byte P-256 scalar, created on first use; only secrets recover replaces it (#603).
const VAPIDField = secrets.VAPIDKeyField

// hexScalar is a new VAPID key's value: the hex of a fresh 32-byte scalar.
func hexScalar() ([]byte, error) {
	k, err := webpush.NewVAPIDScalar(rand.Reader)
	if err != nil {
		return nil, err
	}
	defer clear(k)
	v := make([]byte, hex.EncodedLen(len(k)))
	hex.Encode(v, k)
	return v, nil
}

// publicKeys caches each organisation's latest VAPID public key with the ref of the secret it was
// derived from. A stored VAPID key is never changed in place: a replaced one (secrets recover, #603)
// has a new ref, so the ref, read on every use, tells whether the cached value is current.
var publicKeys sync.Map // core.OrgID → publicKey

type publicKey struct {
	ref uuid.UUID
	pub []byte
}

// errVAPIDKey is a stored VAPID key that is not a 32-byte scalar.
var errVAPIDKey = errors.New("push: the organisation's VAPID key is not usable")

// PublicKey is the organisation's VAPID public key (65 bytes, uncompressed), creating the key on
// first use (notify.EnsureOrgSecret: concurrent first uses keep one key, audited once) and opening
// it with GetForUse in the organisation's transaction. It is always the stored key's, the one
// deliveries sign with. A secret-store error (secrets.ErrDisabled
// without a KEK) is returned as it is.
func PublicKey(ctx context.Context, db *store.Db, sec *secrets.Store, org core.OrgID) ([]byte, error) {
	f := notify.OrgSecret{Key: vapidKey, Field: VAPIDField, New: hexScalar}
	ref, err := notify.EnsureOrgSecret(ctx, db, sec, org, f)
	if err != nil {
		return nil, err
	}
	if v, ok := publicKeys.Load(org); ok {
		if k, ok := v.(publicKey); ok && k.ref == ref {
			return append([]byte(nil), k.pub...), nil
		}
	}
	var pub []byte
	err = db.Tx(ctx, org, func(ctx context.Context, tx *store.OrgTx) error {
		p, err := sec.GetForUse(ctx, tx, ref, secrets.Owner{Table: "orgs", ID: uuid.UUID(org), Field: VAPIDField})
		if err != nil {
			return err
		}
		return p.Use(func(b []byte) error {
			scalar := make([]byte, hex.DecodedLen(len(b)))
			defer clear(scalar)
			if _, err := hex.Decode(scalar, b); err != nil {
				return errVAPIDKey
			}
			v, err := webpush.ParseVAPID(scalar)
			if err != nil {
				return errVAPIDKey
			}
			pub = v.Public
			return nil
		})
	})
	if err != nil {
		return nil, err
	}
	publicKeys.Store(org, publicKey{ref: ref, pub: append([]byte(nil), pub...)})
	return pub, nil
}
