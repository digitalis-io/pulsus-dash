package spec

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// v36CanonicalSHA256 is the SHA-256 of v36-table-fields.json's canonical form; boards/spec.test.ts
// holds the same value, so the two canonical forms are byte-equal.
const v36CanonicalSHA256 = "3971ba82fffa485e2c9beca8a725a89840bccd7a3ad6624fc9ef65703223e480"

// unit:board-spec-table-fields (T28 §6, T28-008, T11-016): board spec v36, the table-fields version.
// The fixture holds a joined table with names, units, a date, decimals and no-value texts, and a
// table with a date in seconds; its first panel has the newest shape, vis.fields on a table, for
// itest:board-spec-old-binary. It is valid and readable by this version only, its canonical form is
// the client's, and v35's fixture upcasts unchanged and keeps its hash.
func TestV36TableFields(t *testing.T) {
	raw := fixture(t, "v36-table-fields.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v36CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v36CanonicalSHA256)
	}
	set := b.Panels[0].Vis.Fields.Overrides[2].Set
	if set.Unit == nil || set.Unit.ID != "dateTime" || set.DisplayName == nil || *set.DisplayName != "Last backup" {
		t.Errorf("panel 0 override 2 = %+v, want a date named Last backup", set)
	}
	v35 := fixture(t, "v35-pie-style.json")
	up, err := DecodeBoardUpTo(v35, 35, 36)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v35-pie-style, 35, 36): %v", err)
	}
	h = ContentHash(canon(t, up))
	if got := fmt.Sprintf("%x", h[:]); got != v35CanonicalSHA256 {
		t.Errorf("ContentHash(v35 upcast) = %s, want %s", got, v35CanonicalSHA256)
	}
	if _, err := DecodeBoardUpTo(raw, 36, 35); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v36, 36, 35) = %v, want ErrSchemaTooNew", err)
	}
}

// unit:board-spec-table-fields: the kinds of fieldKindProps are the ones that take vis.fields, and
// the date units are never a panel's.
func TestDateUnitsAreNotPanelUnits(t *testing.T) {
	for _, id := range dateUnitIDs {
		for _, u := range unitIDs {
			if u == id {
				t.Errorf("unitIDs holds the date unit %s", id)
			}
		}
	}
	if len(dateUnitIDs) != 2 {
		t.Errorf("dateUnitIDs = %v, want dateTime and dateTimeSeconds", dateUnitIDs)
	}
}
