// Package webpush is the Web Push message encryption (RFC 8291, the aes128gcm content coding of
// RFC 8188) and the VAPID authorisation (RFC 8292) of the push integration (#662, T16 §4.9). It
// is a leaf: it imports only the standard library, and it never sends anything (the caller posts
// through the egress client, T18-021).
package webpush

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"time"
)

// The limits: one record of RecordSize bytes; the header is the salt (16), the record size (4),
// the key id length (1) and the sender's public key (65); the record carries the plaintext, its
// delimiter (1) and the AEAD tag (16), so the largest plaintext makes a body of exactly
// RecordSize bytes, the push services' limit.
const (
	RecordSize   = 4096
	HeaderLen    = 86
	MaxPlaintext = RecordSize - HeaderLen - 16 - 1 // 3993
	JWTLifetime  = 12 * time.Hour
)

const (
	saltLen   = 16
	keyLen    = 65 // an uncompressed P-256 point
	authLen   = 16
	delimiter = 0x02 // the last (only) record's padding delimiter
)

// The errors: a receiver key or auth secret of the wrong length or off the curve, and a plaintext
// over MaxPlaintext.
var (
	ErrKey      = errors.New("webpush: the subscription key or auth secret is not usable")
	ErrTooLarge = errors.New("webpush: the plaintext is too large")
)

// Encrypt encrypts plaintext for the user agent's public key uaPublic (65 bytes, uncompressed
// P-256) and auth secret (16 bytes), as one aes128gcm record (RFC 8291 §3.4, delimiter 0x02, no
// padding), with a fresh 16-byte salt from rnd and a fresh ephemeral key. Every call gives another
// body.
func Encrypt(uaPublic, auth, plaintext []byte, rnd io.Reader) ([]byte, error) {
	if err := check(uaPublic, auth, plaintext); err != nil {
		return nil, err
	}
	salt := make([]byte, saltLen)
	if _, err := io.ReadFull(rnd, salt); err != nil {
		return nil, fmt.Errorf("webpush: salt: %w", err)
	}
	eph, err := ecdh.P256().GenerateKey(rnd)
	if err != nil {
		return nil, fmt.Errorf("webpush: ephemeral key: %w", err)
	}
	return encrypt(uaPublic, auth, plaintext, salt, eph)
}

// check validates the inputs: the key's length and point, the auth secret's length, the size.
func check(uaPublic, auth, plaintext []byte) error {
	if len(uaPublic) != keyLen || len(auth) != authLen {
		return ErrKey
	}
	if _, err := ecdh.P256().NewPublicKey(uaPublic); err != nil {
		return ErrKey
	}
	if len(plaintext) > MaxPlaintext {
		return ErrTooLarge
	}
	return nil
}

// encrypt is Encrypt with the salt and the ephemeral key given (the RFC 8291 vector test):
//
//	IKM   = HKDF(salt=auth, ikm=ECDH(eph, ua), info="WebPush: info\x00"‖ua‖as, 32)
//	CEK   = HKDF(salt, IKM, "Content-Encoding: aes128gcm\x00", 16)
//	NONCE = HKDF(salt, IKM, "Content-Encoding: nonce\x00", 12)
//	body  = salt ‖ u32be(4096) ‖ 0x41 ‖ as(65) ‖ AES-128-GCM(CEK, NONCE, plaintext ‖ 0x02)
func encrypt(uaPublic, auth, plaintext, salt []byte, eph *ecdh.PrivateKey) ([]byte, error) {
	if err := check(uaPublic, auth, plaintext); err != nil {
		return nil, err
	}
	if len(salt) != saltLen || eph == nil || eph.Curve() != ecdh.P256() {
		return nil, ErrKey
	}
	ua, err := ecdh.P256().NewPublicKey(uaPublic)
	if err != nil {
		return nil, ErrKey
	}
	shared, err := eph.ECDH(ua)
	if err != nil {
		return nil, ErrKey
	}
	defer clear(shared)
	as := eph.PublicKey().Bytes()
	info := make([]byte, 0, len("WebPush: info\x00")+2*keyLen)
	info = append(append(append(info, "WebPush: info\x00"...), uaPublic...), as...)
	ikm, err := hkdf.Key(sha256.New, shared, auth, string(info), 32)
	if err != nil {
		return nil, fmt.Errorf("webpush: ikm: %w", err)
	}
	defer clear(ikm)
	cek, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, fmt.Errorf("webpush: cek: %w", err)
	}
	defer clear(cek)
	nonce, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, fmt.Errorf("webpush: nonce: %w", err)
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, fmt.Errorf("webpush: cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("webpush: gcm: %w", err)
	}
	body := make([]byte, 0, HeaderLen+len(plaintext)+1+gcm.Overhead())
	body = append(body, salt...)
	body = binary.BigEndian.AppendUint32(body, RecordSize)
	body = append(body, keyLen)
	body = append(body, as...)
	record := make([]byte, 0, len(plaintext)+1)
	record = append(append(record, plaintext...), delimiter)
	defer clear(record)
	return gcm.Seal(body, nonce, record, nil), nil
}
