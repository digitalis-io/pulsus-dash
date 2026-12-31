package tracefacts

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// heldCase is a file of wire/fixtures/trace-held, which the worker of the page reads, too.
type heldCase struct {
	StartNs string `json:"start_ns"`
	Steps   []struct {
		Name    string
		Parent  int
		Kind    uint8
		StartMs float64  `json:"start_ms"`
		EndMs   *float64 `json:"end_ms"` // nil: it still runs
		Flags   uint8
		Hidden  int
	}
	Expect struct {
		Waited []*string
		Path   [][]any // name, from, to in ms
	}
}

func ns(ms float64) int64 { return int64(math.Round(ms * 1e6)) }

// treeOf is a tree over steps, in the order given.
func treeOf(steps []Step) *Tree { return NewTree(len(steps), func(i int) *Step { return &steps[i] }) }

func (c *heldCase) steps(t *testing.T) []Step {
	t.Helper()
	start, err := strconv.ParseInt(c.StartNs, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	out := make([]Step, len(c.Steps))
	for i, s := range c.Steps {
		out[i] = Step{ID: uint64(i) + 1, Start: start + ns(s.StartMs), Kind: s.Kind}
		if s.EndMs != nil {
			out[i].End = start + ns(*s.EndMs)
		}
		switch {
		case s.Flags&Orphan != 0:
			out[i].Parent = 0xdead
		case s.Flags&Ring != 0: // its parent is a step below it
			for k, x := range c.Steps {
				if x.Parent == i {
					out[i].Parent = uint64(k) + 1 //nolint:gosec // few
				}
			}
		case s.Parent >= 0:
			out[i].Parent = uint64(s.Parent) + 1
		}
	}
	return out
}

// unit:held-parity (T23-040): the server's rules over the examples that the page's are held against, in the order they
// are written in and in the opposite one.
func TestHeldFixtures(t *testing.T) {
	files, _ := filepath.Glob("../../../wire/fixtures/trace-held/*.json")
	if len(files) != 29 {
		t.Fatalf("%d examples", len(files))
	}
	for _, f := range files {
		b, err := os.ReadFile(f) //nolint:gosec // a fixture
		if err != nil {
			t.Fatal(err)
		}
		var c heldCase
		if err := json.Unmarshal(b, &c); err != nil {
			t.Fatal(err)
		}
		for _, turned := range []bool{false, true} {
			steps := c.steps(t)
			if turned {
				slices.Reverse(steps)
			}
			tr := treeOf(steps)
			waited, flags := make([]string, len(steps)), make([]uint8, len(steps))
			for i := range tr.Order {
				s := tr.Step(int32(i))
				waited[s.ID-1] = [...]string{"no", "yes", "unsure"}[tr.Waited(int32(i))]
				flags[s.ID-1] = s.Flags
			}
			for i, w := range c.Expect.Waited {
				if want := "yes"; w != nil && waited[i] != *w || w == nil && waited[i] != want {
					t.Errorf("%s, turned %t: %s was waited for: %s", filepath.Base(f), turned, c.Steps[i].Name, waited[i])
				}
				if want := c.Steps[i].Flags; flags[i]&(Orphan|Ring) != want {
					t.Errorf("%s: %s has flags %d, want %d", filepath.Base(f), c.Steps[i].Name, flags[i], want)
				}
			}
			var got, want [][]any
			for _, x := range tr.Path() {
				name := "(made up)"
				if x.Step >= 0 {
					name = c.Steps[tr.Step(x.Step).ID-1].Name
				}
				got = append(got, []any{name, x.From, x.To})
			}
			for _, x := range c.Expect.Path {
				want = append(want, []any{x[0], ns(x[1].(float64)), ns(x[2].(float64))})
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("%s, turned %t: the path is %v, want %v", filepath.Base(f), turned, got, want)
			}
		}
	}
}

// The unsure time of a stretch is what children cover together of which nobody can tell; those of the example sentences.
func TestUnsureTime(t *testing.T) {
	for name, want := range map[string][]int64{"call-not-recorded": {460e6}, "lost-parent": {460e6}, "consumer-direct": {445e6},
		"ring-error": {30e6}, "after-answer": {0, 0, 0}, "part": {0, 0, 0}, "several": {0, 20e6, 0},
		"lost-beside": {0, 960e6, 0}, "lost-short": {0, 460e6, 0}, "several-lost-long": {0, 890e6, 0, 0}, "all-lost": {450e6}} {
		b, err := os.ReadFile("../../../wire/fixtures/trace-held/" + name + ".json") //nolint:gosec // a fixture
		if err != nil {
			t.Fatal(err)
		}
		var c heldCase
		if err := json.Unmarshal(b, &c); err != nil {
			t.Fatal(err)
		}
		var got []int64
		for _, x := range treeOf(c.steps(t)).Path() {
			got = append(got, x.Unsure)
		}
		if !slices.Equal(got, want) {
			t.Errorf("%s: unsure %v, want %v", name, got, want)
		}
	}
	// Two that overlap count once, in every stretch that they lie over, whoever held it.
	const ms = int64(1e6)
	steps := []Step{{ID: 1, Start: ms, End: 101 * ms, Kind: Server}, {ID: 2, Parent: 1, Start: 41 * ms, End: 51 * ms, Kind: Client},
		{ID: 3, Parent: 99, Start: 11 * ms, End: 46 * ms, Kind: Server}, {ID: 4, Parent: 98, Start: 21 * ms, End: 61 * ms, Kind: Server}}
	want := []Stretch{{0, 0, 40 * ms, 30 * ms}, {1, 40 * ms, 50 * ms, 10 * ms}, {0, 50 * ms, 100 * ms, 10 * ms}}
	if got := treeOf(steps).Path(); !slices.Equal(got, want) {
		t.Errorf("path %v, want %v", got, want)
	}
}

func names(tr *Tree) string {
	var b strings.Builder
	for i := range tr.Order {
		_, _ = b.WriteString(strconv.FormatUint(tr.Step(int32(i)).ID, 10) + "<" + strconv.Itoa(int(tr.Parent[i])) + "-" + strconv.Itoa(int(tr.End[i])) + " ")
	}
	return strings.TrimSpace(b.String())
}

// What is wrong with a trace is in the flags of its steps; true beginnings come before steps that lost their parents.
func TestTreeFaults(t *testing.T) {
	steps := []Step{
		{ID: 5, Parent: 77, Start: 1, End: 9},    // lost, and earlier than the first
		{ID: 2, Parent: 1, Start: 9, End: 20},    // begins before its parent
		{ID: 1, Start: 10, End: 100},             // the first
		{ID: 2, Parent: 1, Start: 30, End: 40},   // twice
		{ID: 3, Parent: 2, Start: 12, End: 13},   // below the first of the two
		{ID: 6, Parent: 7, Start: 50, End: 60},   // a ring of two
		{ID: 7, Parent: 6, Start: 49},            // cut here; still runs
		{ID: 8, Parent: 8, Start: 200, End: 190}, // its own parent, and ends before it begins
	}
	tr := treeOf(steps)
	if got, want := names(tr), "1<-1-4 2<0-3 3<1-3 2<0-4 5<-1-5 7<-1-7 6<5-7 8<-1-8"; got != want || tr.MadeUp {
		t.Errorf("the tree is %s, made up %t; want %s", got, tr.MadeUp, want)
	}
	var flags []uint8
	for _, s := range steps {
		flags = append(flags, s.Flags)
	}
	if want := []uint8{Orphan, Clock, 0, Twice, 0, 0, Ring | Running, Ring}; !slices.Equal(flags, want) {
		t.Errorf("flags %v, want %v", flags, want)
	}
	if from, to := tr.Times(7); from != 199 || to != 199 || tr.Start != 1 || tr.Length != 199 {
		t.Errorf("from %d to %d of %d", from, to, tr.Length)
	}
	if _, to := tr.Times(5); to != 199 {
		t.Errorf("what still runs ends at %d", to)
	}
}
