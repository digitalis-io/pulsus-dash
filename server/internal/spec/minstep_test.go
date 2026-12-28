package spec

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// v37CanonicalSHA256 is the SHA-256 of v37-min-step.json's canonical form; boards/spec.test.ts holds the
// same value, so the two canonical forms are byte-equal.
const v37CanonicalSHA256 = "4b61e8b421c49f5eb5b5d887f965f0ab78780c05a5d582e995ce760e0732a086"

// unit:board-spec-min-step (T11-016, ADR-0092): board spec v37, the min-step version. The fixture holds
// durations and variables on one query, on refs and on a log query; its first panel has the newest shape,
// a minStep, for itest:board-spec-old-binary. It is valid and readable by this version only, its canonical
// form is the client's, and v36's fixture upcasts unchanged and keeps its hash.
func TestV37MinStep(t *testing.T) {
	raw := fixture(t, "v37-min-step.json")
	b, err := ParseNewBoard(raw)
	if err != nil {
		t.Fatalf("ParseNewBoard: %v", err)
	}
	c := canon(t, b)
	if want := canon(t, raw); !bytes.Equal(c, want) {
		t.Errorf("Canonical(board) = %s\nwant Canonical(raw) = %s", c, want)
	}
	h := ContentHash(c)
	if got := fmt.Sprintf("%x", h[:]); got != v37CanonicalSHA256 {
		t.Errorf("ContentHash = %s, want %s", got, v37CanonicalSHA256)
	}
	p := b.Panels[0]
	if p.MinStep == nil || *p.MinStep != "5m" || p.Query.DataInterval == nil || *p.Query.DataInterval != "1m" {
		t.Errorf("panel 0 = %+v, want minStep 5m and dataInterval 1m", p)
	}
	up, err := DecodeBoardUpTo(fixture(t, "v36-table-fields.json"), 36, 37)
	if err != nil {
		t.Fatalf("DecodeBoardUpTo(v36-table-fields, 36, 37): %v", err)
	}
	h = ContentHash(canon(t, up))
	if got := fmt.Sprintf("%x", h[:]); got != v36CanonicalSHA256 {
		t.Errorf("ContentHash(v36 upcast) = %s, want %s", got, v36CanonicalSHA256)
	}
	if _, err := DecodeBoardUpTo(raw, 37, 36); !errors.Is(err, ErrSchemaTooNew) {
		t.Errorf("DecodeBoardUpTo(v37, 37, 36) = %v, want ErrSchemaTooNew", err)
	}
}

// unit:board-spec-min-step: the bounds and the two ways to name a variable. What is refused is in
// invalid.json (minstep-*).
func TestStepIntervals(t *testing.T) {
	for _, s := range []string{"15s", "90s", "86400s", "1m", "1440m", "24h", "1d", "$res", "${res}", "$_r", "$" + string(bytes.Repeat([]byte("a"), 64))} {
		if !isStepInterval(s) {
			t.Errorf("isStepInterval(%q) = false, want true", s)
		}
	}
	if s := "$" + string(bytes.Repeat([]byte("a"), 65)); isStepInterval(s) {
		t.Errorf("isStepInterval(%q) = true, want false", s)
	}
}
