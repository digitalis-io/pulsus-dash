package spec

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// v38CanonicalSHA256 is the SHA-256 of v38-all-listed.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v38CanonicalSHA256 = "44d6b289226a657be6090a2c5ccc5f7654bc7767d23e4611fe484b7c904d7f90"

// unit:board-spec-all-listed (T11-016, SRF-017): board spec v38, the all-listed version. The fixture holds
// a custom and a query variable whose All is the values they list, and one whose All is a pattern; its first
// variable has the newest shape for itest:board-spec-old-binary. It is valid and readable by this version
// only, its canonical form is the client's, and v37's fixture upcasts unchanged and keeps its hash.
func TestV38AllListed(t *testing.T) {
	raw := fixture(t, "v38-all-listed.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v38CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v38CanonicalSHA256)
	}
	for i, want := range []string{"listed", "listed", ""} {
		got := ""
		if m := b.Variables[i].AllMode; m != nil {
			got = *m
		}
		if got != want {
			t.Errorf("variable %d allMode = %q, want %q", i, got, want)
		}
	}
	up, err := DecodeBoardUpTo(fixture(t, "v37-min-step.json"), 37, 38)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v37-min-step, 37, 38): %v", err)
	}
	h = ContentHash(canon(t, up))
	if got := fmt.Sprintf("%x", h[:]); got != v37CanonicalSHA256 {
		t.Errorf("ContentHash(v37 upcast) = %s, want %s", got, v37CanonicalSHA256)
	}
	if _, err := DecodeBoardUpTo(raw, 38, 37); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v38, 38, 37) = %v, want ErrSchemaTooNew", err)
	}
}
