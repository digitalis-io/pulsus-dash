package spec

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// v35CanonicalSHA256 is the SHA-256 of v35-pie-style.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v35CanonicalSHA256 = "c74c54c8b0450c969ab39290dcf283afecf671b233057d75c1362777327ff001"

// unit:board-spec-pie-style (T22 §6.5.3, T11-016): board spec v35, the pie-style version. The
// fixture holds a raised donut and a full 3d pie; its first panel has the newest key, for
// itest:board-spec-old-binary. It is valid and readable by this version only, its canonical form
// is the client's, and v34's fixture upcasts unchanged.
func TestV35PieStyle(t *testing.T) {
	raw := fixture(t, "v35-pie-style.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v35CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v35CanonicalSHA256)
	}
	for i, want := range []string{"raised", "3d"} {
		if o := b.Panels[i].Vis.Options; o == nil || o.PieStyle == nil || *o.PieStyle != want {
			t.Errorf("panel %d options = %+v, want pieStyle %s", i, o, want)
		}
	}
	v34 := fixture(t, "v34-field-style.json")
	up, err := DecodeBoardUpTo(v34, 34, 35)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v34-field-style, 34, 35): %v", err)
	}
	parsed, err := ParseBoard(v34)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v34-field-style, 34, 35) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 35, 34); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v35, 35, 34) = %v, want ErrSchemaTooNew", err)
	}
}
