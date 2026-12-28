package spec

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// v39CanonicalSHA256 is the SHA-256 of v39-tile-fields.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v39CanonicalSHA256 = "98435c6013cecc214bdd6cf4106091e44a79b7b5bc24ec9bded2b2505d4ec6eb"

// unit:board-spec-tile-fields (T28 §6, T28-008, T11-016): board spec v39, the tile-fields version. The
// fixture holds vis.fields on a gauge, a bullet, a bar gauge, a bar chart and a pie; its first panel has the
// newest shape for itest:board-spec-old-binary. It is valid and readable by this version only, its canonical
// form is the client's, and v38's fixture upcasts unchanged and keeps its hash.
func TestV39TileFields(t *testing.T) {
	raw := fixture(t, "v39-tile-fields.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v39CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v39CanonicalSHA256)
	}
	for i, kind := range []string{"gauge", "bullet", "bargauge", "barchart", "pie"} {
		if v := b.Panels[i].Vis; v.Kind != kind || v.Fields == nil || len(v.Fields.Overrides) == 0 {
			t.Errorf("panel %d = %+v, want overrides on a %s", i, v, kind)
		}
	}
	up, err := DecodeBoardUpTo(fixture(t, "v38-all-listed.json"), 38, 39)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v38-all-listed, 38, 39): %v", err)
	}
	h = ContentHash(canon(t, up))
	if got := fmt.Sprintf("%x", h[:]); got != v38CanonicalSHA256 {
		t.Errorf("ContentHash(v38 upcast) = %s, want %s", got, v38CanonicalSHA256)
	}
	if _, err := DecodeBoardUpTo(raw, 39, 38); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v39, 39, 38) = %v, want ErrSchemaTooNew", err)
	}
}
