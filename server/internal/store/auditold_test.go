package store

import (
	"encoding/json"
	"math"
	"slices"
	"strconv"
	"testing"
)

// unit:audit-spellings (T11-017): each other spelling of a number is stored as that number, and the usual encoders' are among them.
func TestSpelled(t *testing.T) {
	for _, x := range []struct {
		stored string
		sent   []string
	}{
		{"0.000000001", []string{"1e-9", "1e-09", "1E-9"}},
		{"0.0000000010", []string{"1.0e-9", "1.0E-9"}},
		{"-0.00000015", []string{"-1.5e-7", "-1.5e-07", "-15e-8"}},
		{"1000", []string{"1e3", "1E3", "1e+3", "1E+03", "1.0e3"}},
		{"1500", []string{"1.5e3", "15e2"}},
		{"12500000", []string{"1.25E7", "125e5"}},
		{"1250000000000000000000000", []string{"1.25e+24"}},
		{"0", []string{"-0"}},
		{"0.00", []string{"-0.00"}},
		{"7", nil},
		{"1.50", nil},
	} {
		n := spelled(x.stored)
		for _, s := range x.sent {
			if !slices.Contains(n.others, s) {
				t.Errorf("%s: %v lacks %s", x.stored, n.others, s)
			}
		}
		for _, s := range n.others {
			if asStored(s) != x.stored {
				t.Errorf("%s would be stored as %s, not %s", s, asStored(s), x.stored)
			}
		}
		if x.sent == nil && len(n.others) > 0 {
			t.Errorf("%s: %v", x.stored, n.others)
		}
	}
	for i := -30; i < 30; i++ { // what Go's encoder writes is the first writer's
		f := math.Pow(10, float64(i)) * 1.25
		b, err := json.Marshal(f)
		if err != nil {
			t.Fatal(err)
		}
		n := spelled(asStored(string(b)))
		if got := n.by[0]; got != string(b) && (got != "" || n.text != string(b)) {
			t.Errorf("%s: %q", b, got)
		}
		if want := asStored(strconv.FormatFloat(f, 'e', -1, 64)); want != n.text {
			t.Errorf("%s: %s, want %s", b, n.text, want)
		}
	}
}
