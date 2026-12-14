// Package webpushtest is an independent RFC 8291 decrypter for the push tests (#662): it shares
// no code with package webpush, so a test that decrypts what webpush encrypted checks both.
package webpushtest

import (
	"crypto/ecdh"
	"errors"
)

// Decrypt decrypts an aes128gcm Web Push body for the user agent's private key and auth secret.
func Decrypt(uaPriv *ecdh.PrivateKey, auth, body []byte) ([]byte, error) {
	return nil, errors.New("webpushtest: not implemented")
}
