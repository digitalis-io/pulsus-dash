package secrets

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/binary"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The envelope formats (#571 §3.2, T18-019). AES-256-GCM from crypto/cipher: the Go FIPS 140-3
// module when built or run with GOFIPS140.

const (
	keyLen     = 32 // DEK and KEK
	nonceLen   = 12
	tagLen     = 16
	wrappedLen = nonceLen + keyLen + tagLen // 60

	secretAADPrefix = "pulsus-dash secret v1\x00" // #nosec G101 -- an AAD label, not a credential
	dekAADPrefix    = "pulsus-dash dek v1\x00"
)

// aadBytes is the AAD of a secret value: prefix ‖ org(16) ‖ u16be(len) ‖ owner_table ‖
// owner_id(16) ‖ u16be(len) ‖ field. The length prefixes keep (ab, c) and (a, bc) apart.
func aadBytes(org core.OrgID, o Owner) []byte {
	b := make([]byte, 0, len(secretAADPrefix)+16+2+len(o.Table)+16+2+len(o.Field))
	b = append(b, secretAADPrefix...)
	b = append(b, org[:]...)
	b = binary.BigEndian.AppendUint16(b, uint16(len(o.Table))) // #nosec G115 -- the table is from an allowlist
	b = append(b, o.Table...)
	b = append(b, o.ID[:]...)
	b = binary.BigEndian.AppendUint16(b, uint16(len(o.Field))) // #nosec G115 -- fields are at most 100 bytes
	return append(b, o.Field...)
}

// aadText is the diagnostic text form stored in secrets.aad; GetForUse compares it with the
// recomputed form, but decrypts with aadBytes recomputed from the caller's owner.
func aadText(org core.OrgID, o Owner) string {
	return "v1:" + org.String() + ":" + o.Table + ":" + o.ID.String() + ":" + o.Field
}

// wrapAAD is the AAD of a wrapped DEK: prefix ‖ org(16) ‖ dek_id(16).
func wrapAAD(org, dekID uuid.UUID) []byte {
	b := make([]byte, 0, len(dekAADPrefix)+32)
	b = append(b, dekAADPrefix...)
	b = append(b, org[:]...)
	return append(b, dekID[:]...)
}

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// seal returns GCM_key(value, aad): value followed by the 16-byte tag.
func seal(key, nonce, value, aad []byte) ([]byte, error) {
	g, err := newGCM(key)
	if err != nil {
		return nil, err
	}
	return g.Seal(nil, nonce, value, aad), nil
}

// open reverses seal; any failure (wrong key, AAD, nonce or a tampered text) is ErrBinding.
func open(key, nonce, ct, aad []byte) ([]byte, error) {
	if len(nonce) != nonceLen {
		return nil, ErrBinding
	}
	g, err := newGCM(key)
	if err != nil {
		return nil, ErrBinding
	}
	v, err := g.Open(nil, nonce, ct, aad)
	if err != nil {
		return nil, ErrBinding
	}
	return v, nil
}
