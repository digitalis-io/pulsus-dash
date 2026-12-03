package secrets

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

func TestLast4(t *testing.T) {
	cases := []struct {
		in   string
		want *string
	}{
		{"short-secret", nil},
		{"abcdefghijklmnopqrst", ptr("qrst")},
		{"abcdefghijklmn日本語x", ptr("日本語x")},
	}
	for _, c := range cases {
		got := last4([]byte(c.in))
		switch {
		case c.want == nil && got != nil:
			t.Errorf("last4(%d runes) = %q, want nil", len([]rune(c.in)), *got)
		case c.want != nil && (got == nil || *got != *c.want):
			t.Errorf("last4 = %v, want %q", got, *c.want)
		}
	}
}

func ptr(s string) *string { return &s }

// TestOwnerValidate: an owner or field outside the rules is refused before any SQL (the nil
// transaction would panic on use).
func TestOwnerValidate(t *testing.T) {
	ring, _ := NewKeyring(testKey(t), nil)
	s := New(nil, ring, nil)
	id := uuid.MustParse("0190f2a0-0000-7000-8000-000000000001")
	set := Input{op: OpSet, value: []byte("value")}
	cases := []struct {
		name  string
		owner OwnerRow
		field string
	}{
		{"table", OwnerRow{Table: "boards", ID: id}, "hook.url"},
		{"field slash", OwnerRow{Table: "contact_points", ID: id}, "0/url"},
		{"field empty", OwnerRow{Table: "contact_points", ID: id}, ""},
		{"field long", OwnerRow{Table: "contact_points", ID: id}, strings.Repeat("a", 101)},
		{"nil id", OwnerRow{Table: "contact_points"}, "hook.url"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			defer func() {
				if r := recover(); r != nil {
					t.Fatalf("ApplyAll reached SQL: %v", r)
				}
			}()
			if _, err := s.ApplyAll(context.Background(), nil, core.LocalActor(), c.owner, map[string]Input{c.field: set}); err == nil {
				t.Fatal("ApplyAll accepted the owner")
			}
			if _, err := s.GetForUse(context.Background(), nil, uuid.New(), Owner{Table: c.owner.Table, ID: c.owner.ID, Field: c.field}); err == nil {
				t.Fatal("GetForUse accepted the owner")
			}
		})
	}
}
