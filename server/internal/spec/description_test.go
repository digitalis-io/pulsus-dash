package spec

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// v40CanonicalSHA256 is the SHA-256 of v40-description.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v40CanonicalSHA256 = "9e39c78fdcdb9a2c8f6858f8aab40980f9742fd8e3c77cbbb2c44c9f50d70c4b"

// unit:board-spec-description (VIZ-152, T11-016): board spec v40, the description version. The fixture has a
// description on a data panel, on a widget and, 2,000 characters long, on a panel of a section; its first
// panel has the newest shape for itest:board-spec-old-binary. It is valid and readable by this version only,
// its canonical form is the client's, and v39's fixture upcasts unchanged and keeps its hash.
func TestV40Description(t *testing.T) {
	raw := fixture(t, "v40-description.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v40CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v40CanonicalSHA256)
	}
	up, err := DecodeBoardUpTo(fixture(t, "v39-tile-fields.json"), 39, 40)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v39-tile-fields, 39, 40): %v", err)
	}
	h = ContentHash(canon(t, up))
	if got := fmt.Sprintf("%x", h[:]); got != v39CanonicalSHA256 {
		t.Errorf("ContentHash(v39 upcast) = %s, want %s", got, v39CanonicalSHA256)
	}
	if _, err := DecodeBoardUpTo(raw, 40, 39); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v40, 40, 39) = %v, want ErrSchemaTooNew", err)
	}
}
