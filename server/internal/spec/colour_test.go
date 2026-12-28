package spec

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// v42CanonicalSHA256 is the SHA-256 of v42-colour.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v42CanonicalSHA256 = "5100ae7917fd6e78dbb98b98103769d4632d258bae2ac6fd6f9b6982efee1f82"

// unit:board-spec-colour (T28-004, T11-016): board spec v42, the field-colour version. The fixture has a line
// with colours by name, pattern and query (its first panel, the newest shape for itest:board-spec-old-binary),
// a stat with one for all tiles and one tile's own, bars, and a pie in a section. It is valid and readable by
// this version only, its canonical form is the client's, and v41's fixture upcasts unchanged.
func TestV42Colour(t *testing.T) {
	raw := fixture(t, "v42-colour.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v42CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v42CanonicalSHA256)
	}
	up, err := DecodeBoardUpTo(fixture(t, "v41-legend.json"), 41, 42)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v41-legend, 41, 42): %v", err)
	}
	h = ContentHash(canon(t, up))
	if got := fmt.Sprintf("%x", h[:]); got != v41CanonicalSHA256 {
		t.Errorf("ContentHash(v41 upcast) = %s, want %s", got, v41CanonicalSHA256)
	}
	if _, err := DecodeBoardUpTo(raw, 42, 41); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v42, 42, 41) = %v, want ErrSchemaTooNew", err)
	}
}
