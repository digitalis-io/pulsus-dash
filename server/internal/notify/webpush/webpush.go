// Package webpush is the Web Push message encryption (RFC 8291, aes128gcm of RFC 8188) and the
// VAPID authorisation (RFC 8292) of the push integration (#662, T16 §4.9). It is a leaf: it
// imports only the standard library.
package webpush

import (
	"crypto/ecdh"
	"errors"
	"io"
	"time"
)

// The limits: one record of RecordSize bytes; the header is the salt (16), the record size (4),
// the key id length (1) and the sender's public key (65); a record carries the plaintext, its
// delimiter (1) and the AEAD tag (16).
const (
	RecordSize   = 4096
	HeaderLen    = 86
	MaxPlaintext = RecordSize - HeaderLen - 16 - 1 // 3993
	JWTLifetime  = 12 * time.Hour
)

// The errors: a receiver key or auth secret of the wrong length or off the curve, and a plaintext
// over MaxPlaintext.
var (
	ErrKey      = errors.New("webpush: the subscription key or auth secret is not usable")
	ErrTooLarge = errors.New("webpush: the plaintext is too large")
)

// Encrypt encrypts plaintext for the user agent's key uaPublic (65 bytes) and auth secret (16
// bytes) with a fresh salt and ephemeral key from rnd.
func Encrypt(uaPublic, auth, plaintext []byte, rnd io.Reader) ([]byte, error) {
	return nil, errors.New("webpush: not implemented")
}

func encrypt(uaPublic, auth, plaintext, salt []byte, eph *ecdh.PrivateKey) ([]byte, error) {
	return nil, errors.New("webpush: not implemented")
}
