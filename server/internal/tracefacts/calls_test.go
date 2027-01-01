package tracefacts

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
	"time"
)

// placed is a step of a made-up trace that ran somewhere.
type placed struct {
	at     string // a place; the same letter is the same one
	under  int    // -1: none
	kind   uint8
	failed bool
	id     uint64 // 0: one of its own
	from   int64
	to     int64
}

// callsText writes the calls of steps as `a>b`, with `!` when one failed, `~` when it wasn't waited for and `?` when nobody can tell; `a>` when none took it.
func callsText(steps []placed, ranThere bool) string {
	made := make([]Step, len(steps))
	for i, s := range steps {
		made[i] = Step{ID: s.id, Kind: s.kind, Start: 1_000_001 + s.from, End: 1_000_001 + s.to}
		if s.id == 0 {
			made[i].ID = uint64(100 + i) //nolint:gosec // few
		}
		if s.to == 0 {
			made[i].End = made[i].Start + int64(1000-10*i)
			made[i].Start += int64(i)
		}
		if s.failed {
			made[i].Status = Failed
		}
		switch {
		case s.under == -2:
			made[i].Parent = 0xdead
		case s.under >= 0 && steps[s.under].id != 0:
			made[i].Parent = steps[s.under].id
		case s.under >= 0:
			made[i].Parent = uint64(100 + s.under) //nolint:gosec // few
		}
	}
	t := treeOf(made)
	var out []string
	calls, _ := t.Calls(func(i int32) int32 { return int32(steps[t.Order[i]].at[0]) }, ranThere)
	for _, c := range calls {
		x := steps[t.Order[c.From]].at + ">"
		if c.To >= 0 {
			x += steps[t.Order[c.To]].at
		}
		if c.Failed {
			x += "!"
		}
		out = append(out, x+[...]string{"~", "", "?"}[c.Waited])
	}
	slices.Sort(out)
	return strings.Join(out, " ")
}

// unit:calls, one trace: both sides of a call are one, each attempt is one, and what nobody recorded taking is told apart.
func TestCalls(t *testing.T) {
	for _, c := range []struct {
		name  string
		steps []placed
		want  string
	}{
		{"both sides", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client}, {at: "b", under: 1, kind: Server}, {at: "b", under: 2, kind: Internal}}, "a>b"},
		{"without the side that sends", []placed{{at: "a", under: -1, kind: Server}, {at: "b", under: 0, kind: Server}}, "a>b"},
		{"no kinds at all", []placed{{at: "a", under: -1}, {at: "a", under: 0}, {at: "b", under: 1}}, "a>b"},
		{"itself", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client}, {at: "a", under: 1, kind: Server}}, "a>a"},
		{"three attempts, two failed", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client, failed: true}, {at: "b", under: 1, kind: Server, failed: true},
			{at: "a", under: 0, kind: Client, failed: true}, {at: "b", under: 3, kind: Server}, {at: "a", under: 0, kind: Client}, {at: "b", under: 5, kind: Server}}, "a>b a>b! a>b!"},
		{"only the last of two that one step sent failed", []placed{{at: "a", under: -1, kind: Client, failed: true, from: 0, to: 100}, {at: "b", under: 0, kind: Server, from: 1, to: 20},
			{at: "c", under: 0, kind: Server, from: 30, to: 90}}, "a>b a>c!"},
		{"a step above that failed isn't a side of the call", []placed{{at: "a", under: -1, kind: Server, failed: true}, {at: "b", under: 0, kind: Server}}, "a>b"},
		{"nobody took it", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client, failed: true}}, "a>!"},
		{"a client within a client", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client}, {at: "a", under: 1, kind: Internal}, {at: "a", under: 2, kind: Client}}, "a>"},
		{"a client within a client, taken", []placed{{at: "a", under: -1, kind: Client}, {at: "a", under: 0, kind: Client}, {at: "b", under: 1, kind: Server}}, "a>b"},
		{"taken below a step of its own", []placed{{at: "a", under: -1, kind: Client}, {at: "a", under: 0, kind: Internal}, {at: "b", under: 1, kind: Server}}, "a>b"},
		{"a message", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Producer}, {at: "b", under: 1, kind: Consumer}}, "a>b~"},
		{"a message that nobody took", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Producer}}, "a>~"},
		{"a message whose sender wasn't recorded", []placed{{at: "a", under: -1, kind: Server}, {at: "b", under: 0, kind: Consumer}}, "a>b?"},
		{"clocks that differ", []placed{{at: "a", under: -1, kind: Client, from: 100, to: 200}, {at: "b", under: 0, kind: Server, from: 40, to: 90}, {at: "c", under: 0, kind: Server, from: 190, to: 230}}, "a>b a>c"},
		{"one id for both sides", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client, id: 7}, {at: "b", under: 0, kind: Server, id: 7}, {at: "b", under: 2, kind: Client, id: 9}}, "a>b b>"},
		{"one id for both sides, and one that only sends failed", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client, id: 7, failed: true}, {at: "b", under: 0, kind: Server, id: 7}}, "a>b!"},
		{"one id for both sides, and the one that takes failed", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client, id: 7}, {at: "b", under: 0, kind: Server, id: 7, failed: true}}, "a>b!"},
		{"two hops with one id each", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client, id: 7}, {at: "b", under: 0, kind: Server, id: 7}, {at: "b", under: 2, kind: Client, id: 9, failed: true}, {at: "c", under: 2, kind: Server, id: 9}}, "a>b b>c!"},
		{"two hops, one id, and the second without a side that sends", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client, id: 7}, {at: "b", under: 0, kind: Server, id: 7}, {at: "c", under: 2, kind: Server}}, "a>b b>c"},
		{"one id, and a step within whoever took it", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client, id: 7}, {at: "b", under: 0, kind: Server, id: 7}, {at: "b", under: 2, kind: Internal}, {at: "c", under: 3, kind: Server}}, "a>b b>c"},
		{"one id for a call of itself", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client, id: 7}, {at: "a", under: 0, kind: Server, id: 7}, {at: "a", under: 2, kind: Client, id: 9}, {at: "b", under: 2, kind: Server, id: 9}}, "a>a a>b"},
		{"one id, the other side of the call before wasn't received", []placed{{at: "a", under: -2, kind: Client, id: 7}, {at: "b", under: -2, kind: Server, id: 7}}, "a>b"},
		{"one id, and a message", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Producer, id: 7}, {at: "b", under: 0, kind: Consumer, id: 7}}, "a>b~"},
		{"a side that sends fails above a step within", []placed{{at: "a", under: -1, kind: Server}, {at: "a", under: 0, kind: Client, failed: true}, {at: "a", under: 1, kind: Internal}, {at: "b", under: 2, kind: Server}}, "a>b!"},
		{"a step that came twice", []placed{{at: "a", under: -1, kind: Client}, {at: "b", under: 0, kind: Server, id: 7}, {at: "b", under: 0, kind: Server, id: 7}}, "a>b"},
		{"a call whose sender wasn't received", []placed{{at: "a", under: -1, kind: Server}, {at: "b", under: -2, kind: Server}}, ""},
	} {
		if got := callsText(c.steps, true); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
		if strings.Contains(c.name, "twice") {
			continue // which of the two counts is a matter of order
		}
		// The order in which steps came changes nothing.
		r := rand.New(rand.NewPCG(7, 7)) //nolint:gosec // the same each time
		for range 20 {
			order, turned := r.Perm(len(c.steps)), make([]placed, len(c.steps))
			for i, to := range order {
				x := c.steps[i]
				if x.under >= 0 {
					x.under = order[x.under]
				}
				if x.to == 0 {
					x.from, x.to = int64(i), int64(1000-10*i)
				}
				turned[to] = x
			}
			if got := callsText(turned, true); got != c.want {
				t.Errorf("%s, in the order %v: %q, want %q", c.name, order, got, c.want)
				break
			}
		}
	}
	// Where a value is what a step says of its call, and not where it ran, its being another one is the call already.
	about := []placed{{at: "-", under: -1, kind: Server}, {at: "p", under: 0, kind: Client}, {at: "-", under: 0, kind: Client}}
	if got := callsText(about, false); got != "-> ->p" {
		t.Errorf("a value of the call: %q", got)
	}
	if got := callsText(about, true); got != "-> ->p p>" {
		t.Errorf("a value of the place: %q", got)
	}
}

func TestTiers(t *testing.T) {
	for _, c := range []struct {
		name   string
		links  []Link
		begins []int64
		want   []int32
	}{
		{"nothing", nil, []int64{0, 0}, []int32{0, 0}},
		{"the longest way", []Link{{0, 1, 5}, {0, 2, 1}, {1, 2, 1}, {2, 3, 9}}, []int64{5, 0, 0, 0}, []int32{0, 1, 2, 3}},
		{"itself", []Link{{0, 1, 5}, {1, 1, 9}}, []int64{5, 0}, []int32{0, 1}},
		{"there and back", []Link{{0, 1, 5}, {1, 0, 2}}, []int64{0, 9}, []int32{0, 1}},
		{"there and back as often", []Link{{0, 1, 5}, {1, 0, 5}}, []int64{1, 9}, []int32{1, 0}},
		{"a ring behind an entry", []Link{{0, 1, 5}, {1, 2, 4}, {2, 3, 4}, {3, 1, 1}}, []int64{5, 0, 0, 0}, []int32{0, 1, 2, 3}},
		{"two rings with one place", []Link{{0, 1, 9}, {1, 0, 3}, {1, 2, 9}, {2, 1, 3}}, []int64{9, 0, 0}, []int32{0, 1, 2}},
	} {
		if got := Tiers(len(c.begins), c.links, c.begins); !slices.Equal(got, c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	// Whatever calls whom, the way is finite, and the same links in another order give the same.
	r := rand.New(rand.NewPCG(4, 4)) //nolint:gosec // the same each time
	for range 300 {
		n := 1 + r.IntN(12)
		seen, links := map[string]bool{}, []Link(nil)
		for range r.IntN(40) {
			l := Link{int32(r.IntN(n)), int32(r.IntN(n)), int64(1 + r.IntN(5))} //nolint:gosec // few
			if k := fmt.Sprint(l.From, l.To); !seen[k] {
				seen[k], links = true, append(links, l)
			}
		}
		got := Tiers(n, links, make([]int64, n))
		if slices.Max(got) >= int32(n) || slices.Min(got) != 0 { //nolint:gosec // few
			t.Fatalf("%v of %v", got, links)
		}
		r.Shuffle(len(links), func(i, k int) { links[i], links[k] = links[k], links[i] })
		if again := Tiers(n, links, make([]int64, n)); !slices.Equal(again, got) {
			t.Fatalf("%v, then %v", got, again)
		}
	}
	// The most that an answer has, all in rings.
	var links []Link
	for i := range int32(2000) {
		links = append(links, Link{i % 500, (i*7 + i/500 + 1) % 500, int64(i)})
	}
	start := time.Now()
	Tiers(500, links, make([]int64, 500))
	if d := time.Since(start); d > 3*time.Second {
		t.Errorf("%v", d)
	} else {
		t.Logf("500 places with 2,000 links in rings: %v", d)
	}
}

// Nobody is named when it is in doubt who held a trace, and also when nobody held a quarter of it: only the first keeps it from being counted.
func TestInDoubt(t *testing.T) {
	who := func(step int32) int32 { return step }
	for _, c := range []struct {
		name string
		path []Stretch
		want bool
	}{
		{"nobody is unsure", []Stretch{{0, 0, 60, 0}, {1, 60, 100, 0}}, false},
		{"over half of the longest's time", []Stretch{{0, 0, 60, 31}, {1, 60, 100, 0}}, true},
		{"half of it", []Stretch{{0, 0, 60, 30}, {1, 60, 100, 0}}, false},
		{"none has a quarter", []Stretch{{0, 0, 20, 20}, {1, 20, 40, 20}, {2, 40, 60, 20}, {3, 60, 80, 20}, {4, 80, 100, 20}}, false},
		{"between several beginnings", []Stretch{{0, 0, 30, 0}, {-1, 30, 100, 40}}, true},
		{"between them, and nothing unsure", []Stretch{{0, 0, 30, 0}, {-1, 30, 100, 0}}, false},
		{"no time at all", []Stretch{{0, 0, 0, 0}}, false},
	} {
		if got := InDoubt(c.path, who); got != c.want {
			t.Errorf("%s: %t", c.name, got)
		}
	}
}
