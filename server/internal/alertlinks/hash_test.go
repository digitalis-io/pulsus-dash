package alertlinks

import (
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
)

// hashFixture is wire/fixtures/alert-links/hash.json, shared with client/src/alerts/links/hash.test.ts.
type hashFixture struct {
	Version int `json:"version"`
	Cases   []struct {
		Name      string      `json:"name"`
		Queries   []Query     `json:"queries"`
		Panel     *spec.Panel `json:"panel"`
		Refs      []string    `json:"refs"`
		Canonical string      `json:"canonical"`
		Hash      string      `json:"hash"`
	} `json:"cases"`
	Equal     [][2]string `json:"equal"`
	Different [][2]string `json:"different"`
	Refs      []struct {
		Expr  string   `json:"expr"`
		Named []string `json:"named"`
	} `json:"refs"`
}

func loadHash(t *testing.T) hashFixture {
	t.Helper()
	b, err := os.ReadFile("../../../wire/fixtures/alert-links/hash.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx hashFixture
	if err := json.Unmarshal(b, &fx); err != nil {
		t.Fatal(err)
	}
	if fx.Version != 1 || len(fx.Cases) == 0 {
		t.Fatalf("hash.json version %d with %d cases", fx.Version, len(fx.Cases))
	}
	return fx
}

// unit:rule-query-hash (Go): the canonical form and the hash of every case, the equal and
// different pairs, and the refs an expression names.
func TestQueryHash(t *testing.T) {
	fx := loadHash(t)
	hashes := map[string]string{}
	for _, c := range fx.Cases {
		qs := c.Queries
		if c.Panel != nil {
			qs = PanelQueries(*c.Panel)
		}
		canon, err := Canonical(qs, c.Refs)
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		if string(canon) != c.Canonical {
			t.Errorf("%s: canonical\n%s\nwant\n%s", c.Name, canon, c.Canonical)
		}
		h, err := QueryHash(qs, c.Refs)
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		if h != c.Hash {
			t.Errorf("%s: hash %s, want %s", c.Name, h, c.Hash)
		}
		hashes[c.Name] = h
	}
	for _, p := range fx.Equal {
		if hashes[p[0]] == "" || hashes[p[0]] != hashes[p[1]] {
			t.Errorf("%s and %s: hashes %q and %q, want equal", p[0], p[1], hashes[p[0]], hashes[p[1]])
		}
	}
	for _, p := range fx.Different {
		if hashes[p[0]] == "" || hashes[p[0]] == hashes[p[1]] {
			t.Errorf("%s and %s: hashes %q and %q, want different", p[0], p[1], hashes[p[0]], hashes[p[1]])
		}
	}
	if len(fx.Refs) == 0 {
		t.Fatal("no refs cases")
	}
	for _, r := range fx.Refs {
		got := ReferencedRefs(r.Expr)
		if len(got) == 0 {
			got = []string{}
		}
		if !reflect.DeepEqual(got, r.Named) {
			t.Errorf("ReferencedRefs(%q) = %v, want %v", r.Expr, got, r.Named)
		}
	}
}

func TestClosureMissingRef(t *testing.T) {
	qs := []Query{{"A", "promql", "up"}, {"C", "expression", "A / B"}}
	_, err := Closure(qs, []string{"C"})
	var me *MissingRefError
	if !errors.As(err, &me) || me.Ref != "B" {
		t.Fatalf("Closure = %v, want MissingRefError B", err)
	}
	if _, err := QueryHash(qs, []string{"D"}); !errors.As(err, &me) || me.Ref != "D" {
		t.Fatalf("QueryHash = %v, want MissingRefError D", err)
	}
	got, err := Closure(qs, []string{"A"})
	if err != nil || !reflect.DeepEqual(got, []Query{{"A", "promql", "up"}}) {
		t.Fatalf("Closure(A) = %v, %v", got, err)
	}
}

// unit:rule-query-hash (Go, #647): each ref's own hash, as Explore hashes its query under that ref;
// the fixture's Explore cases; a ref whose closure is missing is omitted.
func TestRefHashes(t *testing.T) {
	fx := loadHash(t)
	seen := 0
	for _, c := range fx.Cases {
		if c.Name != "explore-ref-b" && c.Name != "explore-logql" {
			continue
		}
		seen++
		got := RefHashes(c.Queries)
		if len(c.Refs) != 1 || got[c.Refs[0]] != c.Hash || len(got) != 1 {
			t.Errorf("%s: RefHashes = %v, want {%v: %s}", c.Name, got, c.Refs, c.Hash)
		}
	}
	if seen != 2 {
		t.Fatalf("%d Explore cases in hash.json, want 2", seen)
	}
	qs := []Query{{"A", "promql", "up"}, {"B", "promql", "rate(x[5m])"}, {"C", "expression", "A / B"}}
	got := RefHashes(qs)
	want := map[string]string{}
	for _, r := range []string{"A", "B", "C"} {
		h, err := QueryHash(qs, []string{r})
		if err != nil {
			t.Fatal(err)
		}
		want[r] = h
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("RefHashes = %v, want %v", got, want)
	}
	missing := []Query{{"A", "promql", "up"}, {"C", "expression", "A / D"}}
	got = RefHashes(missing)
	a, _ := QueryHash(missing, []string{"A"})
	if !reflect.DeepEqual(got, map[string]string{"A": a}) {
		t.Errorf("RefHashes with C naming a missing D = %v, want only A", got)
	}
}
