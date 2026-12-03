package spec

import (
	"bytes"
	"encoding/hex"
	"errors"
	"testing"
)

// v32CanonicalSHA256 is the SHA-256 of v32-tooltip.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v32CanonicalSHA256 = "c24ece55f28b91295ce89aad3d9308f1db4d1ba2f6fe061327d638aa8f8b605d"

// unit:board-spec-style (#583; T27-016, T27 §6, T11-016): board spec v32, the tooltip version.
// The fixture holds a line in single mode, one sorted ascending and one hidden in draw order; its
// first panel's first option is tooltip, for itest:board-spec-old-binary. It is valid and readable
// by this version only, round-trips canonically, and v31 upcasts unchanged.
func TestV32Tooltip(t *testing.T) {
	raw := fixture(t, "v32-tooltip.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := hex.EncodeToString(h[:]); got != v32CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v32CanonicalSHA256)
	}
	str := func(p *string) string {
		if p == nil {
			return "-"
		}
		return *p
	}
	want := [][2]string{{"single", "-"}, {"-", "asc"}, {"hidden", "none"}}
	for i, w := range want {
		o := b.Panels[i].Vis.Options
		if o == nil || o.Tooltip == nil {
			t.Fatalf("panel %d options = %+v, want a tooltip", i, o)
		}
		if got := [2]string{str(o.Tooltip.Mode), str(o.Tooltip.Sort)}; got != w {
			t.Errorf("panel %d tooltip = %v, want %v", i, got, w)
		}
	}
	v31 := fixture(t, "v31-fields.json")
	up, err := DecodeBoardUpTo(v31, 31, 32)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v31-fields, 31, 32): %v", err)
	}
	parsed31, err := ParseBoard(v31)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := canon(t, up), canon(t, parsed31); !bytes.Equal(got, want) {
		t.Errorf("DecodeBoardUpTo(v31-fields, 31, 32) = %s, want %s", got, want)
	}
	if _, err := DecodeBoardUpTo(raw, 32, 31); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v32, 32, 31) = %v, want ErrSchemaTooNew", err)
	}
	if BoardSchemaVersion != 32 {
		t.Errorf("BoardSchemaVersion = %d, want 32", BoardSchemaVersion)
	}
}
