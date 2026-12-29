package spec

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// v44CanonicalSHA256 is the SHA-256 of v44-field-thresholds.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v44CanonicalSHA256 = "5eca73682ec7789bfd671a39e6a804c9bf3023b99f227018afd34f03fbdac953"

// unit:board-spec-field-thresholds (VIZ-140, T28-003, T27-003, T11-016): board spec v44, the field-thresholds
// version. The fixture has a stat (its first panel, the newest shape for itest:board-spec-old-binary) in percent,
// with fields that have limits or thresholds of their own, a gauge, a bullet and a bar gauge with both, and a table
// with a column's own. It is valid and readable by this version only, its canonical form is the client's, and v43's
// fixture upcasts unchanged.
func TestV44FieldThresholds(t *testing.T) {
	raw := fixture(t, "v44-field-thresholds.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v44CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v44CanonicalSHA256)
	}
	up, err := DecodeBoardUpTo(fixture(t, "v43-mappings.json"), 43, 44)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v43-mappings, 43, 44): %v", err)
	}
	h = ContentHash(canon(t, up))
	if got := fmt.Sprintf("%x", h[:]); got != v43CanonicalSHA256 {
		t.Errorf("ContentHash(v43 upcast) = %s, want %s", got, v43CanonicalSHA256)
	}
	if _, err := DecodeBoardUpTo(raw, 44, 43); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v44, 44, 43) = %v, want ErrSchemaTooNew", err)
	}
}
