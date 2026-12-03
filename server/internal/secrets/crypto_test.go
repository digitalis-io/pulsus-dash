package secrets

import (
	"bytes"
	"crypto/rand"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

func testKey(t *testing.T) []byte {
	t.Helper()
	k := make([]byte, 32)
	if _, err := rand.Read(k); err != nil {
		t.Fatal(err)
	}
	return k
}

func testOwner() Owner {
	return Owner{Table: "contact_points", ID: uuid.MustParse("0190f2a0-0000-7000-8000-000000000001"), Field: "hook.url"}
}

var testOrg = core.OrgID(uuid.MustParse("0190f2a0-0000-7000-8000-0000000000aa"))

func mustSeal(t *testing.T, dek, value, aad []byte) (nonce, ct []byte) {
	t.Helper()
	nonce = make([]byte, 12)
	if _, err := rand.Read(nonce); err != nil {
		t.Fatal(err)
	}
	ct, err := seal(dek, nonce, value, aad)
	if err != nil {
		t.Fatal(err)
	}
	return nonce, ct
}

func TestSealOpenRoundTrip(t *testing.T) {
	dek := bytes.Repeat([]byte{7}, 32)
	o := testOwner()
	aad := aadBytes(testOrg, o)
	v := []byte("hook-value-123456")
	n1, c1 := mustSeal(t, dek, v, aad)
	n2, c2 := mustSeal(t, dek, v, aad)
	got, err := open(dek, n1, c1, aad)
	if err != nil || !bytes.Equal(got, v) {
		t.Fatalf("open(seal(v)) = %q, %v", got, err)
	}
	if len(c1) != len(v)+16 {
		t.Errorf("ciphertext %d bytes, want %d", len(c1), len(v)+16)
	}
	if bytes.Equal(n1, n2) || bytes.Equal(c1, c2) {
		t.Error("two seals of one value are equal")
	}
	if want := "v1:" + testOrg.String() + ":contact_points:" + o.ID.String() + ":hook.url"; aadText(testOrg, o) != want {
		t.Errorf("aadText = %q, want %q", aadText(testOrg, o), want)
	}
}

func TestOpenRejectsOtherAAD(t *testing.T) {
	dek := testKey(t)
	o := testOwner()
	v := []byte("value")
	nonce, ct := mustSeal(t, dek, v, aadBytes(testOrg, o))
	otherOrg := core.OrgID(uuid.MustParse("0190f2a0-0000-7000-8000-0000000000bb"))
	variants := map[string][]byte{
		"org":      aadBytes(otherOrg, o),
		"table":    aadBytes(testOrg, Owner{Table: "contact_pointz", ID: o.ID, Field: o.Field}),
		"owner_id": aadBytes(testOrg, Owner{Table: o.Table, ID: uuid.MustParse("0190f2a0-0000-7000-8000-000000000002"), Field: o.Field}),
		"field":    aadBytes(testOrg, Owner{Table: o.Table, ID: o.ID, Field: "hook.urk"}),
	}
	for name, aad := range variants {
		if _, err := open(dek, nonce, ct, aad); !errors.Is(err, ErrBinding) {
			t.Errorf("%s changed: open = %v, want ErrBinding", name, err)
		}
	}
	// Length prefixes keep (ab, c) and (a, bc) apart.
	x := aadBytes(testOrg, Owner{Table: "ab", ID: o.ID, Field: "c"})
	y := aadBytes(testOrg, Owner{Table: "a", ID: o.ID, Field: "bc"})
	if len(x) == 0 || bytes.Equal(x, y) {
		t.Error("AAD of (ab, c) equals (a, bc)")
	}
	// The DEK wrap binds the org and the DEK id.
	ring, err := NewKeyring(testKey(t), nil)
	if err != nil || ring == nil {
		t.Fatalf("NewKeyring: %v", err)
	}
	dekID := uuid.MustParse("0190f2a0-0000-7000-8000-0000000000d1")
	wrapped, ref, err := ring.wrapNew(uuid.UUID(testOrg), dekID, dek)
	if err != nil {
		t.Fatal(err)
	}
	if len(wrapped) != 60 {
		t.Errorf("wrapped DEK %d bytes, want 60", len(wrapped))
	}
	if got, err := ring.unwrap(ref, uuid.UUID(testOrg), dekID, wrapped); err != nil || !bytes.Equal(got, dek) {
		t.Errorf("unwrap for A = %v", err)
	}
	if _, err := ring.unwrap(ref, uuid.UUID(otherOrg), dekID, wrapped); !errors.Is(err, ErrBinding) {
		t.Errorf("unwrap for B = %v, want ErrBinding", err)
	}
	if _, err := ring.unwrap(ref, uuid.UUID(testOrg), o.ID, wrapped); !errors.Is(err, ErrBinding) {
		t.Errorf("unwrap for another DEK id = %v, want ErrBinding", err)
	}
}
