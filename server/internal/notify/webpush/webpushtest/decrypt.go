// Package webpushtest is an independent RFC 8291 decrypter for the push tests (#662): it shares
// no code with package webpush (its HKDF is written out with HMAC), so a test that decrypts what
// webpush encrypted checks both. It imports only the standard library.
package webpushtest

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"errors"
)

// errBody is a body that does not decrypt.
var errBody = errors.New("webpushtest: the body does not decrypt")

// hkdf is RFC 5869 extract-then-expand with SHA-256, for at most 32 bytes (one block).
func hkdf(salt, ikm, info []byte, n int) []byte {
	ext := hmac.New(sha256.New, salt)
	ext.Write(ikm)
	prk := ext.Sum(nil)
	exp := hmac.New(sha256.New, prk)
	exp.Write(info)
	exp.Write([]byte{1})
	return exp.Sum(nil)[:n]
}

// Decrypt decrypts an aes128gcm Web Push body (one record) for the user agent's private key and
// auth secret: the header's salt, record size and sender key, then the record, whose padding is
// zero bytes before the last record's delimiter 0x02.
func Decrypt(uaPriv *ecdh.PrivateKey, auth, body []byte) ([]byte, error) {
	if len(body) < 21 {
		return nil, errBody
	}
	salt, rs, idlen := body[:16], binary.BigEndian.Uint32(body[16:20]), int(body[20])
	if idlen != 65 || len(body) < 21+idlen+17 || int64(len(body)-21-idlen) > int64(rs) {
		return nil, errBody
	}
	asPub := body[21 : 21+idlen]
	as, err := ecdh.P256().NewPublicKey(asPub)
	if err != nil {
		return nil, errBody
	}
	shared, err := uaPriv.ECDH(as)
	if err != nil {
		return nil, errBody
	}
	info := append(append([]byte("WebPush: info\x00"), uaPriv.PublicKey().Bytes()...), asPub...)
	ikm := hkdf(auth, shared, info, 32)
	cek := hkdf(salt, ikm, []byte("Content-Encoding: aes128gcm\x00"), 16)
	nonce := hkdf(salt, ikm, []byte("Content-Encoding: nonce\x00"), 12)
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	rec, err := gcm.Open(nil, nonce, body[21+idlen:], nil)
	if err != nil {
		return nil, errBody
	}
	rec = bytes.TrimRight(rec, "\x00")
	if len(rec) == 0 || rec[len(rec)-1] != 0x02 {
		return nil, errBody
	}
	return rec[:len(rec)-1], nil
}
