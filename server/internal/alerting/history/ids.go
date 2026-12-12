package history

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"regexp"

	"github.com/google/uuid"
)

// Instance ids (#576 §4.5): reversible and opaque under the organisation's instance key K. The
// rule key is Kr = HMAC-SHA256(K, "inst1" ‖ rule UUID, all 16 bytes); an id is the lowercase hex
// of the one AES-256 block Kr(labels_hash ‖ 0x00×8). Decrypting under another rule's or
// organisation's key leaves non-zero padding: not found (false accept 2⁻⁶⁴).

// errNoInstance is an instance id that does not open under the rule's key.
var errNoInstance = errors.New("history: unknown instance")

var idPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

// ruleKey is Kr; the caller zeroes it.
func ruleKey(k []byte, rule uuid.UUID) []byte {
	mac := hmac.New(sha256.New, k)
	mac.Write([]byte("inst1"))
	mac.Write(rule[:])
	return mac.Sum(nil)
}

// instanceID is the opaque id of rule's instance lh under K.
func instanceID(k []byte, rule uuid.UUID, lh [8]byte) string {
	kr := ruleKey(k, rule)
	defer clear(kr)
	// A 32-byte key always makes an AES-256 cipher: NewCipher fails only on a key of another size.
	block, err := aes.NewCipher(kr)
	if err != nil {
		return ""
	}
	return idOf(block, lh)
}

// idOf is the opaque id of labels hash lh under a rule key's cipher ("" without one).
func idOf(block cipher.Block, lh [8]byte) string {
	if block == nil {
		return ""
	}
	var in, out [aes.BlockSize]byte
	copy(in[:8], lh[:])
	block.Encrypt(out[:], in[:])
	return hex.EncodeToString(out[:])
}

// parseInstanceID opens an id under rule's key: errNoInstance unless it is 32 lowercase hex whose
// block decrypts to labels_hash ‖ 0x00×8.
func parseInstanceID(k []byte, rule uuid.UUID, s string) ([8]byte, error) {
	var lh [8]byte
	if !idPattern.MatchString(s) {
		return lh, errNoInstance
	}
	var in, out [aes.BlockSize]byte
	if _, err := hex.Decode(in[:], []byte(s)); err != nil {
		return lh, errNoInstance
	}
	kr := ruleKey(k, rule)
	defer clear(kr)
	block, err := aes.NewCipher(kr)
	if err != nil {
		return lh, errNoInstance
	}
	block.Decrypt(out[:], in[:])
	var zero [8]byte
	if subtle.ConstantTimeCompare(out[8:], zero[:]) != 1 {
		return lh, errNoInstance
	}
	copy(lh[:], out[:8])
	return lh, nil
}
