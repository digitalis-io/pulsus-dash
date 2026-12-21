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
// 32-byte P-256 scalar, created on first use and not rotated in v1.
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

// publicKeys caches each organisation's VAPID public key: the key is never rotated in v1, so a
// cached value stays valid for the process's life.
var publicKeys sync.Map // core.OrgID → []byte

// errVAPIDKey is a stored VAPID key that is not a 32-byte scalar.
var errVAPIDKey = errors.New("push: the organisation's VAPID key is not usable")

// PublicKey is the organisation's VAPID public key (65 bytes, uncompressed), creating the key on
// first use (notify.EnsureOrgSecret: concurrent first uses keep one key, audited once) and opening
// it with GetForUse in the organisation's transaction. A secret-store error (secrets.ErrDisabled
// without a KEK) is returned as it is.
func PublicKey(ctx context.Context, db *store.Db, sec *secrets.Store, org core.OrgID) ([]byte, error) {
	if v, ok := publicKeys.Load(org); ok {
		return append([]byte(nil), v.([]byte)...), nil
	}
	f := notify.OrgSecret{Key: vapidKey, Field: VAPIDField, New: hexScalar}
	ref, err := notify.EnsureOrgSecret(ctx, db, sec, org, f)
	if err != nil {
		return nil, err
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
	publicKeys.Store(org, append([]byte(nil), pub...))
	return pub, nil
}
