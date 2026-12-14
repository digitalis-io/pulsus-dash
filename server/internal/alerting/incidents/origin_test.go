package incidents

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

// ADR-0081: a result's bounds, and its explained entities sorted and unique.
func TestValidateOrigin(t *testing.T) {
	many := make([]string, 501)
	for i := range many {
		many[i] = "e" + strings.Repeat("x", i%7)
	}
	for _, c := range []struct {
		name, unit, entity string
		explained          []string
	}{{"empty unit", "", "e1", nil}, {"long unit", strings.Repeat("ü", 201), "e1", nil}, {"long entity", "u", strings.Repeat("e", 257), nil},
		{"501 explained", "u", "", many}, {"empty explained", "u", "", []string{"a", ""}}, {"long explained", "u", "", []string{strings.Repeat("e", 257)}}} {
		if _, err := ValidateOrigin(c.unit, c.entity, c.explained); !errors.Is(err, ErrOriginInvalid) {
			t.Errorf("%s: %v, want ErrOriginInvalid", c.name, err)
		}
	}
	got, err := ValidateOrigin(strings.Repeat("ü", 200), "", []string{"b", "a", "a"})
	if err != nil || !slices.Equal(got, []string{"a", "b"}) {
		t.Errorf("valid: %v %v, want [a b]", got, err)
	}
	if got, err := ValidateOrigin("u", "e1", nil); err != nil || len(got) != 0 {
		t.Errorf("no explained: %v %v", got, err)
	}
}

// ADR-0081: max(createdAt, w + 1 µs, f); an absent bound is ignored.
func TestStampAt(t *testing.T) {
	w, f := T0, T0.Add(time.Second)
	for _, c := range []struct {
		created time.Time
		w, f    *time.Time
		want    time.Time
	}{{T0.Add(-time.Minute), &w, &f, T0.Add(time.Second)}, {T0.Add(5 * time.Second), &w, &f, T0.Add(5 * time.Second)},
		{T0.Add(-time.Minute), &w, nil, T0.Add(time.Microsecond)}, {T0.Add(-time.Minute), nil, nil, T0.Add(-time.Minute)}} {
		if got := StampAt(c.created, c.w, c.f); !got.Equal(c.want) {
			t.Errorf("StampAt(%v, %v, %v) = %v, want %v", c.created, c.w, c.f, got, c.want)
		}
	}
}
