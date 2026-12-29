package spec

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
	"testing"
)

// v46CanonicalSHA256 is the SHA-256 of v46-text-variable.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v46CanonicalSHA256 = "919396f327cf971a1dcac0174bddefc7746194ca385fea7a2c3365149a0adb09"

// unit:board-spec-text-variable (SRF-017, T11-016): board spec v46, the text version. The fixture has a text variable
// that is a regular expression (its first variable, the newest shape for itest:board-spec-old-binary), one without a
// default, and one whose default starts with $, which is doubled. It is valid and readable by this version only, its
// canonical form is the client's, and v45's fixture upcasts unchanged.
func TestV46TextVariable(t *testing.T) {
	raw := fixture(t, "v46-text-variable.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v46CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v46CanonicalSHA256)
	}
	up, err := DecodeBoardUpTo(fixture(t, "v45-colour-by-value.json"), 45, 46)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v45-colour-by-value, 45, 46): %v", err)
	}
	h = ContentHash(canon(t, up))
	if got := fmt.Sprintf("%x", h[:]); got != v45CanonicalSHA256 {
		t.Errorf("ContentHash(v45 upcast) = %s, want %s", got, v45CanonicalSHA256)
	}
	if _, err := DecodeBoardUpTo(raw, 46, 45); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v46, 46, 45) = %v, want ErrSchemaTooNew", err)
	}
}

// 200 code points are counted without the $ that the address form doubles.
func TestTextDefaultLength(t *testing.T) {
	for _, d := range []string{"$$" + strings.Repeat("x", 199), strings.Repeat("é", 200), "$$__all", " "} {
		b := Board{Title: "B", Panels: []Panel{}, Sections: []Section{}, Variables: []Variable{{Name: "q", Kind: "text", Default: []string{d}}}}
		if err := b.Validate(); err != nil {
			t.Errorf("default %.20q: %v", d, err)
		}
	}
}
