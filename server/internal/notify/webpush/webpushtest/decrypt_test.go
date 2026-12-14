package webpushtest

import (
	"bytes"
	"crypto/ecdh"
	"encoding/base64"
	"testing"
)

// TestDecryptRFC8291Vector pins the itests' decrypter to RFC 8291 Appendix A: the example body
// decrypts to the example's plaintext, and one flipped byte fails.
func TestDecryptRFC8291Vector(t *testing.T) {
	d := func(s string) []byte {
		b, err := base64.RawURLEncoding.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	ua, err := ecdh.P256().NewPrivateKey(d("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"))
	if err != nil {
		t.Fatal(err)
	}
	auth := d("BTBZMqHH6r4Tts7J_aSIgg")
	body := d("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")
	got, err := Decrypt(ua, auth, body)
	if err != nil || !bytes.Equal(got, []byte("When I grow up, I want to be a watermelon")) {
		t.Errorf("Decrypt = %q, %v", got, err)
	}
	bad := bytes.Clone(body)
	bad[len(bad)-1] ^= 1
	if _, err := Decrypt(ua, auth, bad); err == nil {
		t.Error("a flipped byte decrypted")
	}
}
