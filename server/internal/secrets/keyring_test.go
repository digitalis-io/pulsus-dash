package secrets

import (
	"bytes"
	"encoding/hex"
	"errors"
	"regexp"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestKeyringID(t *testing.T) {
	a, b := testKey(t), testKey(t)
	ra, err := NewKeyring(a, nil)
	if err != nil || ra == nil {
		t.Fatalf("NewKeyring: %v", err)
	}
	ra2, _ := NewKeyring(a, nil)
	rb, _ := NewKeyring(b, nil)
	re := regexp.MustCompile(`^file#[0-9a-f]{16}$`)
	if !re.MatchString(ra.CurrentID()) {
		t.Fatalf("id %q does not match %s", ra.CurrentID(), re)
	}
	if ra.CurrentID() != ra2.CurrentID() {
		t.Error("id is not stable")
	}
	if ra.CurrentID() == rb.CurrentID() {
		t.Error("two keys share an id")
	}
	if strings.Contains(hex.EncodeToString(a), strings.TrimPrefix(ra.CurrentID(), "file#")) {
		t.Error("id is a slice of the key's hex")
	}
	if r, err := NewKeyring(nil, nil); r != nil || err != nil {
		t.Errorf("NewKeyring(nil) = %v, %v, want nil, nil", r, err)
	}
}

func TestWrapNewUsesPrimaryOnly(t *testing.T) {
	a, b := testKey(t), testKey(t)
	ringBA, err := NewKeyring(b, [][]byte{a})
	if err != nil || ringBA == nil {
		t.Fatalf("NewKeyring: %v", err)
	}
	ringB, _ := NewKeyring(b, nil)
	ringA, _ := NewKeyring(a, nil)
	org := uuid.UUID(testOrg)
	dek := testKey(t)
	for i := range 100 {
		id := uuid.New()
		w, ref, err := ringBA.wrapNew(org, id, dek)
		if err != nil {
			t.Fatal(err)
		}
		if ref != ringB.CurrentID() {
			t.Fatalf("call %d wrapped with %q, want the primary %q", i, ref, ringB.CurrentID())
		}
		if got, err := ringB.unwrap(ref, org, id, w); err != nil || !bytes.Equal(got, dek) {
			t.Fatalf("ring {B} cannot unwrap call %d: %v", i, err)
		}
		if _, err := ringA.unwrap(ref, org, id, w); !errors.Is(err, ErrKEKUnavailable) {
			t.Fatalf("ring {A} unwraps a B-wrapped DEK: %v", err)
		}
	}
	id := uuid.New()
	w, ref, err := ringA.wrapNew(org, id, dek)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := ringBA.unwrap(ref, org, id, w); err != nil || !bytes.Equal(got, dek) {
		t.Errorf("ring {B, extra A} cannot unwrap an A-wrapped DEK: %v", err)
	}
	if got := ringBA.ExtraIDs(); len(got) != 1 || got[0] != ringA.CurrentID() {
		t.Errorf("ExtraIDs = %v, want [%s]", got, ringA.CurrentID())
	}
}

// A derived key is the same on every server, differs by label and KEK, and isn't the KEK or its id.
func TestKeyringDerive(t *testing.T) {
	a, b := bytes.Repeat([]byte{1}, keyLen), bytes.Repeat([]byte{2}, keyLen)
	one, err := NewKeyring(a, [][]byte{b})
	if err != nil {
		t.Fatal(err)
	}
	two, err := NewKeyring(b, [][]byte{a})
	if err != nil {
		t.Fatal(err)
	}
	x, y := one.Derive("cookies"), two.Derive("cookies")
	if len(x) != 2 || !bytes.Equal(x[0], y[1]) || !bytes.Equal(x[1], y[0]) || bytes.Equal(x[0], x[1]) {
		t.Errorf("two servers in the middle of a rotation: %x and %x", x, y)
	}
	if bytes.Equal(x[0], one.Derive("others")[0]) || bytes.Equal(x[0], a) || strings.Contains(one.CurrentID(), hex.EncodeToString(x[0])[:16]) {
		t.Error("the key isn't its label's own")
	}
	if none := (*Keyring)(nil).Derive("cookies"); none != nil {
		t.Errorf("without a KEK: %x", none)
	}
}
