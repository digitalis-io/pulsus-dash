package spec

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// v45CanonicalSHA256 is the SHA-256 of v45-colour-by-value.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v45CanonicalSHA256 = "5c44a4015a33283ca0c9cb5dd0d46a4c965be5d38a925e21452245007592b084"

// unit:board-spec-colour-by-value (T28-004, T11-016): board spec v45, the colour-by-value version. The fixture has
// bar gauges coloured by value: by default (its first panel, the newest shape for itest:board-spec-old-binary), by an
// override beside a default colour, and under thresholds. It is valid and readable by this version only, its canonical
// form is the client's, and v44's fixture upcasts unchanged.
func TestV45ColourByValue(t *testing.T) {
	raw := fixture(t, "v45-colour-by-value.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v45CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v45CanonicalSHA256)
	}
	up, err := DecodeBoardUpTo(fixture(t, "v44-field-thresholds.json"), 44, 45)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v44-field-thresholds, 44, 45): %v", err)
	}
	h = ContentHash(canon(t, up))
	if got := fmt.Sprintf("%x", h[:]); got != v44CanonicalSHA256 {
		t.Errorf("ContentHash(v44 upcast) = %s, want %s", got, v44CanonicalSHA256)
	}
	if _, err := DecodeBoardUpTo(raw, 45, 44); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v45, 45, 44) = %v, want ErrSchemaTooNew", err)
	}
}
