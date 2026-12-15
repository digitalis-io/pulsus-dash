package rca

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"math"
	"math/rand/v2"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
)

// T0 is the tests' reference time.
var T0 = time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)

// mapGraph is an undirected graph.
type mapGraph map[string][]string

func (g mapGraph) Neighbours(e string) []string { return g[e] }

func (g mapGraph) link(a, b string) {
	g[a] = append(g[a], b)
	g[b] = append(g[b], a)
}

// chain is the graph es[0]–es[1]–…
func chain(es ...string) mapGraph {
	g := mapGraph{}
	for i := 1; i < len(es); i++ {
		g.link(es[i-1], es[i])
	}
	return g
}

func day(h, m, s int) time.Time { return time.Date(2026, 12, 1, h, m, s, 0, time.UTC) }

// storyboard is the storyboard's onsets (the earliest per entity) and its graph's edges.
func storyboard() (map[string]time.Time, [][2]string) {
	return map[string]time.Time{"psp-api": day(12, 19, 40), "payments": day(12, 19, 42), "checkout": day(12, 21, 30),
			"gateway": day(12, 22, 10)},
		[][2]string{{"checkout", "gateway"}, {"checkout", "payments"}, {"payments", "psp-api"}}
}

// T15-003: own first (sorted, keys over 256 characters dropped), then the breadth-first search
// within 4 hops and 500 entities; the edges among the scope, each a < b, sorted.
func TestScope(t *testing.T) {
	scope, edges, capped := Scope([]string{"a"}, chain("a", "b", "c", "d", "e", "f"))
	if strings.Join(scope, ",") != "a,b,c,d,e" || capped {
		t.Errorf("chain: scope %v capped %v, want a..e, not capped", scope, capped)
	}
	if want := [][2]string{{"a", "b"}, {"b", "c"}, {"c", "d"}, {"d", "e"}}; !reflect.DeepEqual(edges, want) {
		t.Errorf("chain: edges %v, want %v", edges, want)
	}
	star := mapGraph{}
	for i := range 600 {
		star.link("h", "l"+strconv.Itoa(1000+i))
	}
	scope, edges, capped = Scope([]string{"h"}, star)
	if len(scope) == 0 {
		t.Fatal("star: empty scope")
	}
	if len(scope) != MaxScope || scope[0] != "h" || !capped || len(edges) != MaxScope-1 {
		t.Errorf("star: %d entities, first %q, capped %v, %d edges; want 500, h, capped, 499", len(scope), scope[0], capped, len(edges))
	}
	scope, edges, capped = Scope([]string{"b", "a"}, nil)
	if strings.Join(scope, ",") != "a,b" || len(edges) != 0 || capped {
		t.Errorf("no graph: %v %v %v, want own only", scope, edges, capped)
	}
	long := strings.Repeat("x", 257)
	if scope, _, _ = Scope([]string{long, "a"}, nil); strings.Join(scope, ",") != "a" {
		t.Errorf("a 257-character key kept: %d entities", len(scope))
	}
}

// AI-002: on the storyboard psp-api explains all four and scores 1; payments is second.
func TestRankStoryboard(t *testing.T) {
	onsets, edges := storyboard()
	cs := Rank(onsets, edges)
	if len(cs) != 4 {
		t.Fatalf("%d candidates, want 4", len(cs))
	}
	if cs[0].Entity != "psp-api" || math.Abs(cs[0].Score-1) > 1e-9 || strings.Join(cs[0].Explained, ",") != "checkout,gateway,payments,psp-api" {
		t.Errorf("top %+v, want psp-api scoring 1 and explaining all four", cs[0])
	}
	if cs[1].Entity != "payments" || math.Abs(cs[1].Score-0.98361) > 1e-5 {
		t.Errorf("second %+v, want payments ≈ 0.98361", cs[1])
	}
	if !cs[0].Onset.Equal(day(12, 19, 40)) {
		t.Errorf("top onset %v", cs[0].Onset)
	}
}

// T15-002: a candidate explains only the entities whose onsets are at most 30 s before its own.
func TestRankOnsetSlack(t *testing.T) {
	cs := Rank(map[string]time.Time{"a": T0, "b": T0.Add(-40 * time.Second)}, [][2]string{{"a", "b"}})
	if len(cs) != 2 {
		t.Fatalf("%d candidates", len(cs))
	}
	var a Candidate
	for _, c := range cs {
		if c.Entity == "a" {
			a = c
		}
	}
	if strings.Join(a.Explained, ",") != "a" {
		t.Errorf("Explained(a) = %v, want [a]", a.Explained)
	}
	if cs[0].Entity != "b" {
		t.Errorf("top %q, want b", cs[0].Entity)
	}
}

// T15-002: equal scores and onsets order by entity.
func TestRankOnsetSlackTies(t *testing.T) {
	cs := Rank(map[string]time.Time{"y": T0, "x": T0}, nil)
	if len(cs) != 2 || cs[0].Entity != "x" {
		t.Errorf("top %v, want x", cs)
	}
}

// AI-002: the ranking is the same for every order of its inputs.
func TestRankDeterministic(t *testing.T) {
	onsets, edges := storyboard()
	want := Rank(onsets, edges)
	r := rand.New(rand.NewPCG(7, 11)) //nolint:gosec // a seeded permutation test, not a secret
	for i := range 200 {
		es := slices.Clone(edges)
		r.Shuffle(len(es), func(a, b int) { es[a], es[b] = es[b], es[a] })
		for k := range es {
			if r.IntN(2) == 0 {
				es[k] = [2]string{es[k][1], es[k][0]}
			}
		}
		keys := []string{"psp-api", "payments", "checkout", "gateway"}
		r.Shuffle(len(keys), func(a, b int) { keys[a], keys[b] = keys[b], keys[a] })
		on := map[string]time.Time{}
		for _, k := range keys {
			on[k] = onsets[k]
		}
		if got := Rank(on, es); !reflect.DeepEqual(got, want) {
			t.Fatalf("permutation %d: %+v, want %+v", i, got, want)
		}
	}
	if len(want) == 0 {
		t.Fatal("no candidates")
	}
}

// T15-004: units are onset-qualified, 1 to 200 characters, and never collide.
func TestUnit(t *testing.T) {
	c := Candidate{Entity: "psp-api", Onset: day(12, 19, 40)}
	if got := Unit(c); got != "e7:psp-api@2026-12-01T12:19:40.000Z" {
		t.Errorf("unit %q", got)
	}
	k170, k171 := strings.Repeat("é", 170), strings.Repeat("x", 171)
	u170 := Unit(Candidate{Entity: k170, Onset: T0})
	if u170 != "e170:"+k170+"@2026-12-01T10:00:00.000Z" || utf8.RuneCountInString(u170) != 200 {
		t.Errorf("170-character key: %d characters %q", utf8.RuneCountInString(u170), u170)
	}
	sum := sha256.Sum256([]byte(k171))
	hx := hex.EncodeToString(sum[:])[:40]
	u171 := Unit(Candidate{Entity: k171, Onset: T0})
	if u171 != "h:"+hx+"@2026-12-01T10:00:00.000Z" || utf8.RuneCountInString(u171) != 67 {
		t.Errorf("171-character key: %q", u171)
	}
	twin := Unit(Candidate{Entity: "h:" + hx, Onset: T0})
	if twin == u171 {
		t.Errorf("the key equal to x's hash form collides: %q", twin)
	}
	for _, u := range []string{Unit(c), u170, u171, twin} {
		if _, err := incidents.ValidateOrigin(u, "e", []string{"e"}); err != nil {
			t.Errorf("%q: %v", u, err)
		}
	}
}

// Code review r1 #2: every input is in the hash; the order of the scope is not.
func TestInputsHash(t *testing.T) {
	base := func() Inputs {
		onsets, edges := storyboard()
		return Inputs{From: T0, To: T0.Add(time.Hour), Scope: []string{"checkout", "gateway", "payments", "psp-api"}, Edges: edges, Onsets: onsets}
	}
	h := base().Hash()
	if len(h) != 32 {
		t.Fatalf("hash of %d bytes, want 32", len(h))
	}
	for name, f := range map[string]func(*Inputs){
		"onset +1 ms": func(in *Inputs) { in.Onsets["gateway"] = in.Onsets["gateway"].Add(time.Millisecond) },
		"an edge":     func(in *Inputs) { in.Edges = in.Edges[1:] },
		"To":          func(in *Inputs) { in.To = in.To.Add(time.Millisecond) },
		"Degraded":    func(in *Inputs) { in.Degraded = true },
		"Capped":      func(in *Inputs) { in.Capped = true },
	} {
		in := base()
		f(&in)
		if bytes.Equal(in.Hash(), h) {
			t.Errorf("%s: the hash did not change", name)
		}
	}
	in := base()
	slices.Reverse(in.Scope)
	if !bytes.Equal(in.Hash(), h) {
		t.Error("the scope's order changed the hash")
	}
}

// Code review r2 #4: onsets are canonical to the millisecond once loaded, so two input sets whose
// microsecond order swaps within one millisecond rank and hash the same.
func TestCanonicalOnsetsRankAndHash(t *testing.T) {
	early, late := T0.Add(100*time.Microsecond), T0.Add(700*time.Microsecond)
	a := canonicalOnsets(map[string]time.Time{"e1": late, "e2": early})
	b := canonicalOnsets(map[string]time.Time{"e1": early, "e2": late})
	edges := [][2]string{{"e1", "e2"}}
	ra, rb := Rank(a, edges), Rank(b, edges)
	if !reflect.DeepEqual(ra, rb) || len(ra) == 0 || ra[0].Entity != "e1" {
		t.Errorf("ranks differ or the tie is not broken by key: %+v vs %+v", ra, rb)
	}
	ha := Inputs{Onsets: a, Edges: edges}.Hash()
	hb := Inputs{Onsets: b, Edges: edges}.Hash()
	if !bytes.Equal(ha, hb) {
		t.Error("hashes differ")
	}
	if !ra[0].Onset.Equal(T0) {
		t.Errorf("onset %v, want T0 (truncated to the millisecond)", ra[0].Onset)
	}
}
