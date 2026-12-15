package incidents

import (
	"context"
	"errors"
	"fmt"
	"math"
	"math/rand/v2"
	"slices"
	"strconv"
	"testing"
	"time"
)

// #707 part 1: the per-organisation graph snapshot (§3.1) and its hop search (§4.3).

// chainEdges is the storyboard chain gateway–checkout–payments–psp-api.
func chainEdges() []GraphEdge {
	return []GraphEdge{{"gateway", "checkout"}, {"checkout", "payments"}, {"payments", "psp-api"}}
}

func mustSnapshot(t testing.TB, d GraphData) *Snapshot {
	t.Helper()
	s, err := BuildSnapshot(context.Background(), d, 3_000_000)
	if err != nil {
		t.Fatalf("BuildSnapshot: %v", err)
	}
	return s
}

// TestBuildSnapshot (§3.1): both directions, no self-loop, no empty key, no duplicate; sorted
// neighbours; nil for an unknown key; AsOf kept.
func TestBuildSnapshot(t *testing.T) {
	asOf := T0.Add(-time.Minute)
	s := mustSnapshot(t, GraphData{Edges: []GraphEdge{{"a", "b"}, {"b", "a"}, {"a", "a"}, {"", "c"}, {"b", "c"}, {"a", "b"}}, AsOf: asOf})
	if got := s.Edges(); got != 2 {
		t.Errorf("Edges() = %d, want 2", got)
	}
	for _, c := range []struct {
		e    string
		want []string
	}{{"a", []string{"b"}}, {"b", []string{"a", "c"}}, {"c", []string{"b"}}, {"z", nil}} {
		if got := s.Neighbours(c.e); !slices.Equal(got, c.want) || (c.want == nil && got != nil) {
			t.Errorf("Neighbours(%q) = %#v, want %#v", c.e, got, c.want)
		}
	}
	if !s.AsOf().Equal(asOf) {
		t.Errorf("AsOf() = %v, want %v", s.AsOf(), asOf)
	}
}

// TestBuildSnapshotTooLarge (§4.2): the cap counts the edges as given, duplicates included.
func TestBuildSnapshotTooLarge(t *testing.T) {
	d := GraphData{Edges: []GraphEdge{{"a", "b"}, {"b", "a"}, {"b", "c"}, {"c", "b"}}}
	if _, err := BuildSnapshot(context.Background(), d, 3); !errors.Is(err, ErrGraphTooLarge) {
		t.Errorf("cap 3: err %v, want ErrGraphTooLarge", err)
	}
	s, err := BuildSnapshot(context.Background(), d, 4)
	if err != nil {
		t.Fatalf("cap 4: %v", err)
	}
	if got := s.Edges(); got != 2 {
		t.Errorf("cap 4: Edges() = %d, want 2", got)
	}
}

// TestSnapshotStoryboardChain (issue acceptance 1): the storyboard chain's hops and the one-hop
// score with an origin, inside the window.
func TestSnapshotStoryboardChain(t *testing.T) {
	h := mustSnapshot(t, GraphData{Edges: chainEdges()}).Hops()
	for _, c := range []struct {
		e    string
		ents []string
		want int
	}{{"payments", []string{"psp-api"}, 1}, {"gateway", []string{"psp-api"}, 3}, {"payments", []string{"payments"}, 0},
		{"ledger", []string{"psp-api"}, -1}, {"", []string{"psp-api"}, -1}} {
		if got := h(c.e, c.ents); got != c.want {
			t.Errorf("hops(%q, %v) = %d, want %d", c.e, c.ents, got, c.want)
		}
	}
	if sc := Score(true, 1, true); sc < 0.6 || math.Abs(sc-0.8104) > 1e-4 {
		t.Errorf("Score(true, 1, true) = %.4f, want 0.8104", sc)
	}
}

// TestSnapshotAliases (issue: non-canonical keys): an alias resolves to its canonical key on both
// sides; an identity or empty alias is dropped.
func TestSnapshotAliases(t *testing.T) {
	s := mustSnapshot(t, GraphData{Edges: chainEdges(), Aliases: map[string]string{"svc-payments": "payments", "x": "x", "": "y"}})
	h := s.Hops()
	for _, c := range []struct {
		e    string
		ents []string
		want int
	}{{"svc-payments", []string{"psp-api"}, 1}, {"svc-payments", []string{"payments"}, 0}, {"payments", []string{"svc-payments"}, 0}} {
		if got := h(c.e, c.ents); got != c.want {
			t.Errorf("hops(%q, %v) = %d, want %d", c.e, c.ents, got, c.want)
		}
	}
	if got := s.Canonical("x"); got != "x" {
		t.Errorf("Canonical(x) = %q, want x", got)
	}
	if got := s.Canonical(""); got != "" {
		t.Errorf("Canonical(\"\") = %q, want \"\"", got)
	}
	if got := s.Canonical("svc-payments"); got != "payments" {
		t.Errorf("Canonical(svc-payments) = %q, want payments", got)
	}
}

// TestSnapshotEmptyIsSameEntity (§4.3): an empty snapshot answers exactly SameEntity.
func TestSnapshotEmptyIsSameEntity(t *testing.T) {
	h := mustSnapshot(t, GraphData{}).Hops()
	r := rand.New(rand.NewPCG(707, 0)) // #nosec G404 -- a seeded test fixture
	pool := []string{"", "e1", "e2", "e3", "e4", "e5"}
	for i := range 500 {
		e := pool[r.IntN(len(pool))]
		ents := make([]string, r.IntN(4))
		for j := range ents {
			ents[j] = pool[r.IntN(len(pool))]
		}
		if got, want := h(e, ents), SameEntity(e, ents); got != want {
			t.Fatalf("query %d: hops(%q, %v) = %d, SameEntity %d", i, e, ents, got, want)
		}
	}
}

// TestSnapshotHopsEqualsGraphHops (§4.3): the snapshot's balls answer as GraphHops over the same
// graph, on random graphs (one closure past its memo cap) and on a star past the 10 000 cap.
func TestSnapshotHopsEqualsGraphHops(t *testing.T) {
	r := rand.New(rand.NewPCG(707, 1)) // #nosec G404 -- a seeded test fixture
	for gi := range 50 {
		keys := make([]string, 300)
		for i := range keys {
			keys[i] = fmt.Sprintf("k%03d", i)
		}
		edges := make([]GraphEdge, 900)
		for i := range edges {
			edges[i] = GraphEdge{keys[r.IntN(len(keys))], keys[r.IntN(len(keys))]}
		}
		s := mustSnapshot(t, GraphData{Edges: edges})
		want := GraphHops(s)
		got := s.Hops()
		if gi == 0 {
			got = s.hops(500) // past its memo cap: balls computed and dropped
		}
		pool := append([]string{"", "unknown"}, keys...)
		es := make([]string, 40) // repeated e
		for i := range es {
			es[i] = pool[r.IntN(len(pool))]
		}
		for q := range 2000 {
			e := es[r.IntN(len(es))]
			ents := make([]string, 1+r.IntN(6))
			for j := range ents {
				ents[j] = pool[r.IntN(len(pool))]
			}
			r.Shuffle(len(ents), func(i, j int) { ents[i], ents[j] = ents[j], ents[i] })
			if g, w := got(e, ents), want(e, ents); g != w {
				t.Fatalf("graph %d query %d: hops(%q, %v) = %d, GraphHops %d", gi, q, e, ents, g, w)
			}
		}
	}
	var star []GraphEdge
	leaf := func(i int) string { return fmt.Sprintf("l%05d", i) }
	for i := range 10050 {
		star = append(star, GraphEdge{"hub", leaf(i)})
	}
	s := mustSnapshot(t, GraphData{Edges: star})
	got, want := s.Hops(), GraphHops(s)
	for _, c := range []struct {
		e    string
		ents []string
		cap  bool
	}{{leaf(0), []string{"hub"}, false}, {leaf(0), []string{leaf(10049)}, true}, {leaf(0), []string{leaf(5)}, false},
		{"hub", []string{leaf(10049)}, false}, {leaf(7), []string{leaf(10049), "hub"}, false}} {
		g, w := got(c.e, c.ents), want(c.e, c.ents)
		if g != w {
			t.Errorf("star: hops(%q, %v) = %d, GraphHops %d", c.e, c.ents, g, w)
		}
		if c.cap && g != -1 {
			t.Errorf("star: hops(%q, %v) = %d, want -1 (past the cap)", c.e, c.ents, g)
		}
	}
}

// countingCtx counts its Err calls; it never ends.
type countingCtx struct {
	context.Context
	n int
}

func (c *countingCtx) Err() error { c.n++; return nil }

// TestBuildSnapshotCancelPhases (code review r1 #3): a cancellation at the start of any phase
// after the sort ends the build before the next phase, never with a snapshot; the alias copy
// checks its ctx every 65 536 aliases.
func TestBuildSnapshotCancelPhases(t *testing.T) {
	d := bigGraph(200_000)
	d.Aliases = map[string]string{}
	for i := range 200_000 {
		d.Aliases["alias-"+strconv.Itoa(i)] = "k" + strconv.Itoa(i%1000)
	}
	next := map[string]string{"rank": "count", "count": "fill", "fill": "rows", "rows": "alias", "alias": ""}
	for _, at := range []string{"rank", "count", "alias"} {
		ctx, cancel := context.WithCancel(context.Background())
		var seen []string
		ctx = context.WithValue(ctx, buildPhaseKey{}, func(p string) {
			seen = append(seen, p)
			if p == at {
				cancel()
			}
		})
		s, err := BuildSnapshot(ctx, d, 3_000_000)
		cancel()
		if !errors.Is(err, context.Canceled) || s != nil {
			t.Errorf("cancelled at %s: (%v, %v), want (nil, context.Canceled)", at, s != nil, err)
		}
		if !slices.Contains(seen, at) {
			t.Errorf("cancelled at %s: phases %v never reached it", at, seen)
		}
		if n := next[at]; n != "" && slices.Contains(seen, n) {
			t.Errorf("cancelled at %s: the build went on to %s (phases %v)", at, n, seen)
		}
	}
	plain := GraphData{Edges: d.Edges[:10]}
	without := &countingCtx{Context: context.Background()}
	if _, err := BuildSnapshot(without, plain, 3_000_000); err != nil {
		t.Fatal(err)
	}
	plain.Aliases = d.Aliases
	with := &countingCtx{Context: context.Background()}
	if _, err := BuildSnapshot(with, plain, 3_000_000); err != nil {
		t.Fatal(err)
	}
	if extra := with.n - without.n; extra < 200_000/65_536 {
		t.Errorf("the alias copy checked its ctx %d times over 200 000 aliases, want ≥ 3", extra)
	}
}

// phaseCtx counts its Err calls per BuildSnapshot phase (set by the phase hook) and answers
// context.Canceled from the cancelAt-th call in cancelPhase on.
type phaseCtx struct {
	context.Context
	phase       string
	counts      map[string]int
	seen        []string
	cancelPhase string
	cancelAt    int
}

func (c *phaseCtx) Err() error {
	c.counts[c.phase]++
	if c.cancelPhase != "" && c.phase == c.cancelPhase && c.counts[c.phase] >= c.cancelAt {
		return context.Canceled
	}
	return nil
}

// buildPhased runs BuildSnapshot under a phaseCtx.
func buildPhased(d GraphData, cancelPhase string, cancelAt int) (*Snapshot, *phaseCtx, error) {
	pc := &phaseCtx{Context: context.Background(), counts: map[string]int{}, cancelPhase: cancelPhase, cancelAt: cancelAt}
	ctx := context.WithValue(pc, buildPhaseKey{}, func(p string) { pc.phase = p; pc.seen = append(pc.seen, p) })
	s, err := BuildSnapshot(ctx, d, 3_000_000)
	return s, pc, err
}

// TestBuildSnapshotCancelLargeRow (code review r2 #1): one row of 2M entries (the hub's, 100 000
// distinct neighbours) is sorted and compacted with a ctx check every 65 536 entries; a
// cancellation inside it ends the build at that check.
func TestBuildSnapshotCancelLargeRow(t *testing.T) {
	r := rand.New(rand.NewPCG(707, 3)) // #nosec G404 -- a seeded test fixture
	leaves := make([]string, 100_000)
	for i := range leaves {
		leaves[i] = "leaf-" + strconv.Itoa(i)
	}
	edges := make([]GraphEdge, 2_000_000)
	distinct := map[string]bool{}
	for i := range edges {
		l := leaves[r.IntN(len(leaves))]
		edges[i] = GraphEdge{"hub", l}
		distinct[l] = true
	}
	d := GraphData{Edges: edges}
	s, pc, err := buildPhased(d, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	want := make([]string, 0, len(distinct))
	for l := range distinct {
		want = append(want, l)
	}
	slices.Sort(want)
	if nb := s.Neighbours("hub"); !slices.Equal(nb, want) {
		t.Errorf("hub: %d neighbours, want the %d distinct leaves in byte order", len(nb), len(want))
	}
	// The rows phase holds 4M entries (2M in the hub's row): at least one check per 65 536.
	if n := pc.counts["rows"]; n < 4_000_000/65_536 {
		t.Errorf("rows phase: %d ctx checks over 4M entries, want ≥ %d", n, 4_000_000/65_536)
	}
	s, pc, err = buildPhased(d, "rows", 3)
	if !errors.Is(err, context.Canceled) || s != nil {
		t.Errorf("cancelled inside the hub's row: (%v, %v), want (nil, context.Canceled)", s != nil, err)
	}
	if n := pc.counts["rows"]; n != 3 {
		t.Errorf("rows phase: %d checks, want 3 (it returns at the cancelling check)", n)
	}
	if slices.Contains(pc.seen, "alias") {
		t.Errorf("the build went on to the alias phase: %v", pc.seen)
	}
}

// TestBuildSnapshotCancelOrderFill (code review r2 #1): the key order's fill checks its ctx every
// 65 536 keys; a cancellation there ends the build before the rank phase.
func TestBuildSnapshotCancelOrderFill(t *testing.T) {
	d := bigGraph(600_000) // 300 000 keys
	_, pc, err := buildPhased(d, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	if n := pc.counts["sort"]; n < 1+300_000/65_536 {
		t.Errorf("sort phase: %d ctx checks over 300 000 keys, want ≥ %d", n, 1+300_000/65_536)
	}
	s, pc, err := buildPhased(d, "sort", 2)
	if !errors.Is(err, context.Canceled) || s != nil {
		t.Errorf("cancelled in the order fill: (%v, %v), want (nil, context.Canceled)", s != nil, err)
	}
	if slices.Contains(pc.seen, "rank") {
		t.Errorf("the build went on to the rank phase: %v", pc.seen)
	}
}

// TestRadixSortMatchesSort (code review r3): the large-row radix sort, then the row compaction,
// equals slices.Sort plus dedup: values at the byte boundaries, large ones and repeats.
func TestRadixSortMatchesSort(t *testing.T) {
	r := rand.New(rand.NewPCG(707, 4)) // #nosec G404 -- a seeded test fixture
	bounds := []int32{0, 1, 254, 255, 256, 257, 65_534, 65_535, 65_536, 65_537, 16_777_215, 16_777_216,
		16_777_217, 1 << 30, math.MaxInt32 - 1, math.MaxInt32}
	for _, n := range []int{1, 2, 300, 65_537, 200_000} {
		for _, pool := range []string{"boundaries", "random", "repeats"} {
			row := make([]int32, n)
			for i := range row {
				switch pool {
				case "boundaries":
					row[i] = bounds[r.IntN(len(bounds))]
				case "random":
					row[i] = r.Int32()
				default:
					row[i] = int32(r.IntN(7)) * 65_536 // #nosec G115 -- small
				}
			}
			want := slices.Clone(row)
			slices.Sort(want)
			want = slices.Compact(want)
			got := slices.Clone(row)
			if err := radixSort(context.Background(), got, make([]int32, n), func() error { return nil }); err != nil {
				t.Fatal(err)
			}
			if !slices.IsSorted(got) {
				t.Fatalf("n %d %s: radix result not sorted", n, pool)
			}
			if got = slices.Compact(got); !slices.Equal(got, want) {
				t.Errorf("n %d %s: radix sort plus dedup differs from slices.Sort plus dedup (%d vs %d values)", n, pool, len(got), len(want))
			}
		}
	}
}
