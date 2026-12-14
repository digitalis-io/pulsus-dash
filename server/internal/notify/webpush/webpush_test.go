package webpush

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webpush/webpushtest"
)

// TestEncryptRFC8291Vector (RFC 8291 Appendix A): the example's salt and sender key give the
// example's body byte for byte.
func TestEncryptRFC8291Vector(t *testing.T) {
	eph, err := ecdh.P256().NewPrivateKey(b64(t, vecASPrivate))
	if err != nil {
		t.Fatal(err)
	}
	got, err := encrypt(b64(t, vecUAPublic), b64(t, vecAuth), []byte(vecPlaintext), b64(t, vecSalt), eph)
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	if want := b64(t, vecBody); !bytes.Equal(got, want) {
		t.Errorf("body\n got %x\nwant %x", got, want)
	}
}

// TestEncryptBounds (RFC 8188, RFC 8291 §4): the largest plaintext fills the 4096-byte record
// exactly and decrypts; two encryptions differ (fresh salt and key); a key of the wrong length or
// off the curve and a short auth secret are ErrKey; one byte more is ErrTooLarge.
func TestEncryptBounds(t *testing.T) {
	ua, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	_, _ = rand.Read(auth)
	pt := bytes.Repeat([]byte{'p'}, MaxPlaintext)
	if MaxPlaintext != 3993 {
		t.Errorf("MaxPlaintext = %d, want 3993", MaxPlaintext)
	}
	a, err := Encrypt(ua.PublicKey().Bytes(), auth, pt, rand.Reader)
	if err != nil {
		t.Fatalf("Encrypt: %v", err)
	}
	b, err := Encrypt(ua.PublicKey().Bytes(), auth, pt, rand.Reader)
	if err != nil {
		t.Fatalf("Encrypt: %v", err)
	}
	if len(a) != RecordSize || len(b) != RecordSize {
		t.Errorf("lengths %d %d, want %d", len(a), len(b), RecordSize)
	}
	if bytes.Equal(a, b) {
		t.Error("two encryptions are equal")
	}
	for _, body := range [][]byte{a, b} {
		got, err := webpushtest.Decrypt(ua, auth, body)
		if err != nil || !bytes.Equal(got, pt) {
			t.Errorf("decrypt: %v (equal %v)", err, bytes.Equal(got, pt))
		}
	}
	offCurve := append([]byte{4}, bytes.Repeat([]byte{1}, 64)...)
	for name, c := range map[string]struct{ ua, auth []byte }{
		"ua 64 bytes":  {ua.PublicKey().Bytes()[:64], auth},
		"ua off-curve": {offCurve, auth},
		"auth 15":      {ua.PublicKey().Bytes(), auth[:15]},
	} {
		if _, err := Encrypt(c.ua, c.auth, []byte("x"), rand.Reader); !errors.Is(err, ErrKey) {
			t.Errorf("%s: %v, want ErrKey", name, err)
		}
	}
	if _, err := Encrypt(ua.PublicKey().Bytes(), auth, append(pt, 'p'), rand.Reader); !errors.Is(err, ErrTooLarge) {
		t.Errorf("3994 bytes: %v, want ErrTooLarge", err)
	}
}
