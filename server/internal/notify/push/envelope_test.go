package push

import (
	"bytes"
	"encoding/hex"
	"errors"
	"strings"
	"testing"
)

// TestEnvelopeCodec (PDP1 v1, T16 §4.10): the exact bytes of a small envelope, its round trip,
// and the strict decode: a wrong magic, a field count other than 6, a truncation and a trailing
// byte are refused; an envelope of 3073 bytes is ErrEnvelope.
func TestEnvelopeCodec(t *testing.T) {
	e := Envelope{Flags: 1, Sev: 2, Body: "b", Tag: "t", URL: "u"}
	b, err := e.Encode()
	if err != nil {
		t.Fatalf("Encode: %v", err)
	}
	want, _ := hex.DecodeString(strings.ReplaceAll("50445031 0001 02 06 0000 0001 62 0001 74 0001 75 0000 0000", " ", ""))
	if !bytes.Equal(b, want) || len(b) != 23 {
		t.Fatalf("Encode = %x, want %x", b, want)
	}
	got, err := DecodeEnvelope(b)
	if err != nil || got.Flags != 1 || got.Sev != 2 || got.Title != "" || got.Body != "b" || got.Tag != "t" || got.URL != "u" ||
		len(got.Ack) != 0 || len(got.Card) != 0 {
		t.Errorf("DecodeEnvelope = %+v, %v", got, err)
	}
	full := Envelope{Body: "body", URL: "https://dash.example.test/a/r/0000000000000001/a.b", Ack: []byte{1, 2}, Card: []byte{3}}
	fb, err := full.Encode()
	if err != nil {
		t.Fatal(err)
	}
	if rt, err := DecodeEnvelope(fb); err != nil || rt.Body != full.Body || rt.URL != full.URL || !bytes.Equal(rt.Ack, full.Ack) ||
		!bytes.Equal(rt.Card, full.Card) {
		t.Errorf("round trip = %+v, %v", rt, err)
	}
	badMagic := bytes.Clone(b)
	badMagic[3] = '2'
	five := bytes.Clone(b[:len(b)-2])
	five[7] = 5
	for name, x := range map[string][]byte{"magic": badMagic, "n = 5": five, "truncated": b[:len(b)-1], "trailing": append(bytes.Clone(b), 0),
		"empty": nil} {
		if _, err := DecodeEnvelope(x); !errors.Is(err, ErrEnvelope) {
			t.Errorf("%s: %v, want ErrEnvelope", name, err)
		}
	}
	// 4 + 2 + 1 + 1 + 6 × 2 = 20 bytes of framing: a body of 3053 bytes makes 3073.
	big := Envelope{Body: strings.Repeat("x", MaxEnvelope+1-20)}
	if _, err := big.Encode(); !errors.Is(err, ErrEnvelope) {
		t.Errorf("3073 bytes: %v, want ErrEnvelope", err)
	}
	fits := Envelope{Body: strings.Repeat("x", MaxEnvelope-20)}
	if fb, err := fits.Encode(); err != nil || len(fb) != MaxEnvelope {
		t.Errorf("3072 bytes: %d, %v", len(fb), err)
	}
}
