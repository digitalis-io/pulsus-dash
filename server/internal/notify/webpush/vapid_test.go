package webpush

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"math/big"
	"strings"
	"testing"
	"time"
)

// TestVAPIDAuthorization (RFC 8292 §2, §3): the header is "vapid t=<jwt>, k=<public key>", the JWT
// header and claims are exactly these bytes (aud the endpoint's origin, exp now + 12 h), and the
// signature is r‖s over the signing input, verifying under the public key.
func TestVAPIDAuthorization(t *testing.T) {
	v, err := ParseVAPID(b64(t, vecASPrivate))
	if err != nil {
		t.Fatalf("ParseVAPID: %v", err)
	}
	if !bytes.Equal(v.Public, b64(t, vecASPublic)) {
		t.Errorf("Public %x, want the example's", v.Public)
	}
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	h, err := v.Authorization("https://push.example.test:8443/wpush/v2/abc", "https://dash.example.test", now, rand.Reader)
	if err != nil {
		t.Fatalf("Authorization: %v", err)
	}
	rest, ok := strings.CutPrefix(h, "vapid t=")
	if !ok {
		t.Fatalf("header %q", h)
	}
	jwt, k, ok := strings.Cut(rest, ", k=")
	if !ok || k != vecASPublic {
		t.Fatalf("k = %q, want %q", k, vecASPublic)
	}
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		t.Fatalf("jwt %q", jwt)
	}
	if got := string(b64(t, parts[0])); got != `{"typ":"JWT","alg":"ES256"}` {
		t.Errorf("header %s", got)
	}
	if got := string(b64(t, parts[1])); got != `{"aud":"https://push.example.test:8443","exp":1767268800,"sub":"https://dash.example.test"}` {
		t.Errorf("claims %s", got)
	}
	sig := b64(t, parts[2])
	if len(sig) != 64 {
		t.Fatalf("signature %d bytes, want 64", len(sig))
	}
	pub, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), v.Public)
	if err != nil {
		t.Fatal(err)
	}
	d := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if !ecdsa.Verify(pub, d[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Error("the signature does not verify")
	}
	for _, p := range parts {
		if strings.ContainsAny(p, "=+/") {
			t.Errorf("part %q is not unpadded base64url", p)
		}
		if _, err := base64.RawURLEncoding.DecodeString(p); err != nil {
			t.Errorf("part %q: %v", p, err)
		}
	}
}

// TestAudience: the endpoint's origin, lowercase, without a default port; user info, no host and
// other schemes are refused.
func TestAudience(t *testing.T) {
	for in, want := range map[string]string{
		"https://FCM.example.test/x":   "https://fcm.example.test",
		"https://h.example.test:443/x": "https://h.example.test",
		"http://localhost:8080/p":      "http://localhost:8080",
	} {
		if got, err := Audience(in); err != nil || got != want {
			t.Errorf("Audience(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, in := range []string{"https://u:p@h.example.test/", "ftp://h/"} {
		if got, err := Audience(in); err == nil {
			t.Errorf("Audience(%q) = %q, want an error", in, got)
		}
	}
}
