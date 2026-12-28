package spec

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// v41CanonicalSHA256 is the SHA-256 of v41-legend.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v41CanonicalSHA256 = "94769a0d12c954358086ee995147e6d01a609bc768ebab2644011359b8e2506b"

// unit:board-spec-legend (VIZ-057, T22-019, T11-016): board spec v41, the legend-table version. The fixture has
// a table beside the chart with chosen columns and a first sort (its first panel, the newest shape for
// itest:board-spec-old-binary), a sorted list, and a pie that has them all and ignores them. It is valid and
// readable by this version only, its canonical form is the client's, and v40's fixture upcasts unchanged.
func TestV41Legend(t *testing.T) {
	raw := fixture(t, "v41-legend.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v41CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v41CanonicalSHA256)
	}
	up, err := DecodeBoardUpTo(fixture(t, "v40-description.json"), 40, 41)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v40-description, 40, 41): %v", err)
	}
	h = ContentHash(canon(t, up))
	if got := fmt.Sprintf("%x", h[:]); got != v40CanonicalSHA256 {
		t.Errorf("ContentHash(v40 upcast) = %s, want %s", got, v40CanonicalSHA256)
	}
	if _, err := DecodeBoardUpTo(raw, 41, 40); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v41, 41, 40) = %v, want ErrSchemaTooNew", err)
	}
}
