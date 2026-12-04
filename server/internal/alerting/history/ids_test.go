package history

import (
	"bytes"
	"errors"
	"regexp"
	"testing"

	"github.com/google/uuid"
)

// TestInstanceIDs (#576 §4.5): ids are 32 hex, differ per organisation key and per rule (also for
// rules sharing their first 8 bytes and the labels), round-trip, and a rule's id does not open
// under another rule or another organisation (not found).
func TestInstanceIDs(t *testing.T) {
	k1, k2 := bytes.Repeat([]byte{1}, 32), bytes.Repeat([]byte{2}, 32)
	r := uuid.MustParse("0a0b0c0d-0e0f-1011-1213-141516171819")
	r2 := r
	r2[15] ^= 0xff // R′ shares R's first 8 bytes (and 14 more)
	lh := [8]byte{1, 2, 3, 4, 5, 6, 7, 8}
	hex32 := regexp.MustCompile(`^[0-9a-f]{32}$`)
	a := instanceID(k1, r, lh)
	if !hex32.MatchString(a) {
		t.Fatalf("id %q is not 32 lowercase hex", a)
	}
	if b := instanceID(k2, r, lh); b == a {
		t.Error("the same id under two organisations' keys")
	}
	if b := instanceID(k1, r2, lh); b == a {
		t.Error("the same id for two rules")
	}
	if b := instanceID(k1, r, [8]byte{1, 2, 3, 4, 5, 6, 7, 9}); b == a {
		t.Error("the same id for two instances")
	}
	if a != instanceID(k1, r, lh) {
		t.Error("an id is not stable")
	}
	got, err := parseInstanceID(k1, r, a)
	if err != nil || got != lh {
		t.Fatalf("round trip = %x, %v; want %x", got, err, lh)
	}
	for name, f := range map[string]func() ([8]byte, error){
		"other rule": func() ([8]byte, error) { return parseInstanceID(k1, r2, a) },
		"other org":  func() ([8]byte, error) { return parseInstanceID(k2, r, a) },
		"R′ on R":    func() ([8]byte, error) { return parseInstanceID(k1, r, instanceID(k1, r2, lh)) },
		"not hex":    func() ([8]byte, error) { return parseInstanceID(k1, r, "zz"+a[2:]) },
		"short":      func() ([8]byte, error) { return parseInstanceID(k1, r, a[:30]) },
		"upper":      func() ([8]byte, error) { return parseInstanceID(k1, r, "AB"+a[2:]) },
	} {
		if _, err := f(); !errors.Is(err, errNoInstance) {
			t.Errorf("%s: %v, want not found", name, err)
		}
	}
}
