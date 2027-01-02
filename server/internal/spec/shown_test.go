package spec

import (
	"bytes"
	"errors"
	"fmt"
	"slices"
	"testing"
)

// v47CanonicalSHA256 is the SHA-256 of v47-shown.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v47CanonicalSHA256 = "42493d8117fbea70d99fee674b2f911fefcd06886c92a41d2d578d9b2dd6fde3"

// unit:board-spec-shown (VIZ-153, T11-016): board spec v47, the shown version: each choice, on kinds that have it and on one that
// hasn't. It is valid and readable by this version only, its canonical form is the client's, and v46's fixture upcasts unchanged.
func TestV47Shown(t *testing.T) {
	raw := fixture(t, "v47-shown.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v47CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v47CanonicalSHA256)
	}
	up, err := DecodeBoardUpTo(fixture(t, "v46-text-variable.json"), 46, 47)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v46-text-variable, 46, 47): %v", err)
	}
	h = ContentHash(canon(t, up))
	if got := fmt.Sprintf("%x", h[:]); got != v46CanonicalSHA256 {
		t.Errorf("ContentHash(v46 upcast) = %s, want %s", got, v46CanonicalSHA256)
	}
	if _, err := DecodeBoardUpTo(raw, 47, 46); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v47, 47, 46) = %v, want ErrSchemaTooNew", err)
	}
	// Another choice is another look of its panel.
	p := b.Panels[0]
	other := "range"
	p.Vis.Shown = &other
	if got := panelParts(&b.Panels[0], &p); !slices.Equal(got, []string{partLook}) {
		t.Errorf("what changed: %v, want the look", got)
	}
}
