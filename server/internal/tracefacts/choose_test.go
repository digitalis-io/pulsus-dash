package tracefacts

import (
	"math/rand/v2"
	"slices"
	"testing"
)

// made is a made-up trace of n steps: overlaps, clocks, rings, lost parents, steps that go on or still run.
func made(r *rand.Rand, n int) []Step {
	steps := make([]Step, n)
	for i := range steps {
		s := Step{ID: uint64(i) + 1, Kind: uint8(r.IntN(6)), Start: 1e15 + r.Int64N(1000)*1000} //nolint:gosec // 0 to 5
		s.End = s.Start + r.Int64N(1_000_000)
		if i > 0 && r.IntN(50) > 0 {
			p := steps[r.IntN(i)]
			s.Parent = p.ID
			if r.IntN(4) > 0 { // inside its parent
				s.Start = p.Start + r.Int64N(max(1, p.End-p.Start))
				s.End = s.Start + r.Int64N(max(1, p.End-s.Start))
			}
		}
		switch r.IntN(60) {
		case 0:
			s.End = 0
		case 1:
			s.Parent = 1 << 40
		case 2:
			s.Parent = r.Uint64N(uint64(n)) + 1 //nolint:gosec // few
		case 3:
			s.ID = r.Uint64N(uint64(i)+1) + 1 //nolint:gosec // few
		}
		steps[i] = s
	}
	r.Shuffle(n, func(a, b int) { steps[a], steps[b] = steps[b], steps[a] })
	return steps
}

func covers(t *testing.T, what string, path []Stretch, from, to int64) {
	t.Helper()
	at := from
	for i, x := range path {
		if x.From != at || x.To <= x.From || x.Unsure < 0 || x.Unsure > x.To-x.From || i > 0 && path[i-1].Step == x.Step {
			t.Fatalf("%s: stretch %d of %d is %+v after %d", what, i, len(path), x, at)
		}
		at = x.To
	}
	if at != to {
		t.Fatalf("%s: covered to %d of %d", what, at, to)
	}
}

// slowUnsure is the unsure time of a stretch worked out moment by moment: under a step whose caller isn't known, or an unsure child.
func slowUnsure(tr *Tree, x Stretch) (sum int64) {
	var edges []int64
	var of []interval
	for i := range tr.Order {
		i := int32(i) //nolint:gosec // few
		lost := tr.Step(i).Flags&(Orphan|Ring) != 0 && (i > 0 || tr.MadeUp)
		if lost || x.Step >= 0 && tr.Parent[i] == x.Step && tr.Waited(i) == Unsure {
			a, b := tr.Times(i)
			a, b = max(a, x.From), min(b, x.To)
			if a < b {
				of, edges = append(of, interval{a, b}), append(edges, a, b)
			}
		}
	}
	slices.Sort(edges)
	for k := 1; k < len(edges); k++ {
		if slices.ContainsFunc(of, func(d interval) bool { return d.from <= edges[k-1] && edges[k] <= d.to }) {
			sum += edges[k] - edges[k-1]
		}
	}
	return sum
}

// prop:path-covers, the server's half (T23-040): the path covers the first step without a gap; no step that wasn't surely
// waited for is on it, nor one below such a step; and the order in which the steps came changes nothing.
func TestPathCovers(t *testing.T) {
	r := rand.New(rand.NewPCG(5, 1)) //nolint:gosec // the same traces each time
	for round := range 2000 {
		steps := made(r, 1+r.IntN(60))
		tr := treeOf(steps)
		from, to := int64(0), tr.Length
		if !tr.MadeUp {
			from, to = tr.Times(0)
		}
		path := tr.Path()
		covers(t, "all", path, from, to)
		for _, x := range path {
			if got := slowUnsure(tr, x); x.Unsure != got {
				t.Fatalf("round %d: %+v is unsure for %d", round, x, got)
			}
			for i := x.Step; i >= 0; i = tr.Parent[i] {
				if tr.Waited(i) != Yes {
					t.Fatalf("round %d: step %d is on the path, below one that was waited for: %d", round, x.Step, tr.Waited(i))
				}
			}
		}
		if slices.ContainsFunc(steps, func(s Step) bool { return s.Flags&Twice != 0 }) {
			continue // which of two is the first depends on the order
		}
		again := slices.Clone(steps)
		slices.Reverse(again)
		for i := range again {
			again[i].Flags = 0
		}
		if other := treeOf(again); names(other) != names(tr) || !slices.Equal(other.Path(), path) {
			t.Fatalf("round %d: another order gives another tree", round)
		}
	}
}

// unit:trace-cut (T06-031): of too many steps those that are sent have their parents, all left out are counted once, and
// the path of all is told by those that are sent.
func TestChoose(t *testing.T) {
	r := rand.New(rand.NewPCG(5, 2)) //nolint:gosec // the same traces each time
	for round := range 1000 {
		steps := made(r, 1+r.IntN(80))
		tr := treeOf(steps)
		most, ofPath := 2+r.IntN(60), r.IntN(20)
		c := tr.Choose(most, ofPath)
		n := len(steps)
		if len(c.Sent) != min(n, most) || len(c.Parent) != len(c.Sent) || len(c.End) != len(c.Sent) || len(c.Hidden) != len(c.Sent) {
			t.Fatalf("round %d: %d sent of %d, at most %d", round, len(c.Sent), n, most)
		}
		sent := map[int32]int32{}
		hidden, tops := 0, 0
		for i, p := range c.Sent {
			i := int32(i) //nolint:gosec // few
			if i > 0 && c.Sent[i-1] >= p {
				t.Fatalf("round %d: not in the tree's order", round)
			}
			sent[p] = i
			want := int32(-1)
			if q := tr.Parent[p]; q >= 0 {
				var ok bool
				if want, ok = sent[q]; !ok {
					t.Fatalf("round %d: the parent of %d wasn't sent before it", round, p)
				}
			}
			if c.Parent[i] != want {
				t.Fatalf("round %d: parent %d, want %d", round, c.Parent[i], want)
			}
			hidden += int(c.Hidden[i])
		}
		for i := range c.Sent {
			i := int32(i) //nolint:gosec // few
			for k := range c.Sent {
				k := int32(k) //nolint:gosec // few
				below := c.Sent[k] > c.Sent[i] && c.Sent[k] < tr.End[c.Sent[i]]
				if below != (k > i && k < c.End[i]) {
					t.Fatalf("round %d: %d is below %d: %t; end %d", round, k, i, below, c.End[i])
				}
			}
		}
		for p := range tr.Order {
			if _, ok := sent[int32(p)]; !ok && tr.Parent[p] < 0 { //nolint:gosec // few
				tops++
			}
		}
		if left := n - len(c.Sent); hidden != left && !tr.MadeUp || hidden > left || tr.MadeUp && tops == 0 && hidden != left {
			t.Fatalf("round %d: %d hidden of %d left out", round, hidden, left)
		}
		if n <= most {
			if c.Path != nil {
				t.Fatalf("round %d: a path though all are sent", round)
			}
			continue
		}
		from, to := int64(0), tr.Length
		if !tr.MadeUp {
			from, to = tr.Times(0)
		}
		covers(t, "cut", c.Path, from, to)
		whole := tr.Path()
		var unsureAll, unsure int64
		for _, x := range whole {
			unsureAll += x.Unsure
		}
		for _, x := range c.Path {
			unsure += x.Unsure
			mid := (x.From + x.To) / 2
			k := slices.IndexFunc(whole, func(y Stretch) bool { return y.From <= mid && mid < y.To })
			at := whole[k].Step
			for at >= 0 {
				if _, ok := sent[at]; ok {
					break
				}
				if at = tr.Parent[at]; at < 0 && !tr.MadeUp {
					at = 0
				}
			}
			want := int32(-1)
			if at >= 0 {
				want = sent[at]
			}
			if x.Step != want {
				t.Fatalf("round %d: at %d step %d held, want %d", round, mid, x.Step, want)
			}
		}
		if unsure != unsureAll {
			t.Fatalf("round %d: %d ns unsure, want %d", round, unsure, unsureAll)
		}
	}
}

// Those that held longest are sent whatever their level is, the rest from the top, the longest first; and several
// beginnings are seen as such by who gets them.
func TestChooseOrder(t *testing.T) {
	steps := []Step{{ID: 1, Start: 1, End: 1001, Kind: Server}}
	for i := uint64(2); i <= 9; i++ { // a chain, the last of which holds nearly all
		steps = append(steps, Step{ID: i, Parent: i - 1, Start: int64(i), End: 1000, Kind: Internal}) //nolint:gosec // few
	}
	for i := uint64(10); i < 40; i++ { // short ones right below the first
		steps = append(steps, Step{ID: i, Parent: 1, Start: 1, End: 1 + int64(i)/20, Kind: Internal}) //nolint:gosec // few
	}
	tr := treeOf(steps)
	ids := func(c *Choice) (out []uint64) {
		for _, p := range c.Sent {
			out = append(out, tr.Step(p).ID)
		}
		slices.Sort(out)
		return out
	}
	if got, want := ids(tr.Choose(11, 1)), []uint64{1, 2, 3, 4, 5, 6, 7, 8, 9, 20, 21}; !slices.Equal(got, want) {
		t.Errorf("sent %v, want %v", got, want)
	}
	if got := ids(tr.Choose(11, 0)); slices.Contains(got, 3) {
		t.Errorf("level by level: %v", got)
	}
	// A step whose parent is lost, and all below it, count for the first step when they are left out.
	lost := []Step{{ID: 1, Start: 1, End: 1000}, {ID: 2, Parent: 1, Start: 1, End: 900}, {ID: 3, Parent: 1, Start: 1, End: 800},
		{ID: 4, Parent: 99, Start: 5, End: 700}, {ID: 5, Parent: 98, Start: 6, End: 50}, {ID: 6, Parent: 5, Start: 6, End: 40}, {ID: 7, Parent: 6, Start: 6, End: 30}}
	if c := treeOf(lost).Choose(4, 0); !slices.Equal(c.Hidden, []int32{3, 0, 0, 0}) {
		t.Errorf("hidden %v", c.Hidden)
	}
	two := []Step{{ID: 1, Start: 1, End: 1000}, {ID: 2, Start: 2000, End: 2001}}
	for i := uint64(3); i < 20; i++ {
		two = append(two, Step{ID: i, Parent: 1, Start: 1, End: 900})
	}
	tr = treeOf(two)
	if got := ids(tr.Choose(4, 4)); !tr.MadeUp || !slices.Contains(got, 2) {
		t.Errorf("two beginnings: sent %v", got)
	}
}

// A chain as deep as a trace may be, and a step with as many children, take a moment and no recursion.
func TestLargest(t *testing.T) {
	const n = 250_000
	deep, wide := make([]Step, n), make([]Step, n)
	for i := range n {
		id := uint64(i) + 1 //nolint:gosec // small
		deep[i] = Step{ID: id, Parent: id - 1, Start: int64(i) + 1, End: 3*n - int64(i), Kind: Internal}
		wide[i] = Step{ID: id, Parent: 1, Start: 2 + 2*int64(i), End: 3 + 2*int64(i), Kind: Internal}
	}
	wide[0] = Step{ID: 1, Start: 1, End: 3 * n, Kind: Server}
	for name, steps := range map[string][]Step{"deep": deep, "wide": wide} {
		tr := treeOf(steps)
		c := tr.Choose(100_000, 20_000)
		if len(c.Sent) != 100_000 || c.Hidden[0] == 0 && name == "wide" {
			t.Errorf("%s: %d sent", name, len(c.Sent))
		}
		from, to := tr.Times(0)
		covers(t, name, c.Path, from, to)
	}
}
