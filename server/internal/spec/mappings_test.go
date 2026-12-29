package spec

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// v43CanonicalSHA256 is the SHA-256 of v43-mappings.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v43CanonicalSHA256 = "7a539890b0abc2c753fd1f9f14e6f517cccb6a579ac0737d9d0594f8c4a2219b"

// unit:board-spec-mappings (VIZ-141, T28-005, T11-016): board spec v43, the field-mappings version. The fixture
// has a stat (its first panel, the newest shape for itest:board-spec-old-binary) with mappings for all its tiles,
// others for one and an empty list for some, a table with texts and a pattern, a line, and one panel of every other
// kind that takes them. It is valid and readable by this version only, its canonical form is the client's with the
// empty list in it, and v42's fixture upcasts unchanged.
func TestV43Mappings(t *testing.T) {
	raw := fixture(t, "v43-mappings.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	if !bytes.Contains(c, []byte(`"mappings":[]`)) {
		t.Error("the empty list of an override is lost")
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v43CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v43CanonicalSHA256)
	}
	up, err := DecodeBoardUpTo(fixture(t, "v42-colour.json"), 42, 43)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v42-colour, 42, 43): %v", err)
	}
	h = ContentHash(canon(t, up))
	if got := fmt.Sprintf("%x", h[:]); got != v42CanonicalSHA256 {
		t.Errorf("ContentHash(v42 upcast) = %s, want %s", got, v42CanonicalSHA256)
	}
	if _, err := DecodeBoardUpTo(raw, 43, 42); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v43, 43, 42) = %v, want ErrSchemaTooNew", err)
	}
}
