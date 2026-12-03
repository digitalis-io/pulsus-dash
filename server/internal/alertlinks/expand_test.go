package alertlinks

import (
	"encoding/json"
	"errors"
	"os"
	"sort"
	"testing"
)

// TestExpandFixture: Expand gives each `expand` case of wire/fixtures/expressions/expand.json byte
// for byte (T07 §4.14 v1), and refuses a chained ref, an unknown ref and no ref.
func TestExpandFixture(t *testing.T) {
	b, err := os.ReadFile("../../../wire/fixtures/expressions/expand.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		Expand []struct {
			Name     string            `json:"name"`
			Refs     map[string]string `json:"refs"`
			Expr     string            `json:"expr"`
			Expanded string            `json:"expanded"`
		} `json:"expand"`
	}
	if err := json.Unmarshal(b, &fx); err != nil {
		t.Fatal(err)
	}
	if len(fx.Expand) == 0 {
		t.Fatal("no expand cases")
	}
	for _, c := range fx.Expand {
		qs := []Query{{Ref: "C", Lang: "expression", Text: c.Expr}}
		refs := make([]string, 0, len(c.Refs))
		for r := range c.Refs {
			refs = append(refs, r)
		}
		sort.Strings(refs)
		for _, r := range refs {
			qs = append(qs, Query{Ref: r, Lang: "promql", Text: c.Refs[r]})
		}
		got, err := Expand(c.Expr, qs)
		if err != nil || got != c.Expanded {
			t.Errorf("%s: Expand = %q, %v; want %q", c.Name, got, err, c.Expanded)
		}
	}
	qs := []Query{{Ref: "A", Lang: "promql", Text: "up"}, {Ref: "B", Lang: "expression", Text: "A * 2"}}
	if _, err := Expand("A / B", qs); !errors.Is(err, ErrExpressionChained) {
		t.Errorf("chained: %v, want ErrExpressionChained", err)
	}
	var missing *MissingRefError
	if _, err := Expand("A / C", qs); !errors.As(err, &missing) || missing.Ref != "C" {
		t.Errorf("unknown ref: %v, want *MissingRefError{C}", err)
	}
	if _, err := Expand("1 + 2", qs); !errors.Is(err, ErrExpressionNone) {
		t.Errorf("no ref: %v, want ErrExpressionNone", err)
	}
}
