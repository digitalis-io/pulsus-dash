package tracefacts

import (
	"encoding/json"
	"math"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"testing"
)

type splitBy struct{ Scope, Key, Intrinsic string }

func (b splitBy) text() string {
	if b.Intrinsic != "" {
		return b.Intrinsic
	}
	return b.Scope + "." + b.Key
}

// splitCase is a file of wire/fixtures/trace-splits, which the worker of the page reads, too.
type splitCase struct {
	Steps []struct {
		Parent          int
		Kind            uint8
		Resource, Attrs map[string]any
	}
	Splits []struct {
		By     splitBy
		Values int
		Score  float64
	}
	Chosen splitBy
}

// unit:splits-parity (T23-041): the server chooses as the page does.
func TestSplitFixtures(t *testing.T) {
	files, _ := filepath.Glob("../../../wire/fixtures/trace-splits/*.json")
	if len(files) != 8 {
		t.Fatalf("%d examples", len(files))
	}
	for _, f := range files {
		b, err := os.ReadFile(f) //nolint:gosec // a fixture
		if err != nil {
			t.Fatal(err)
		}
		var c splitCase
		if err := json.Unmarshal(b, &c); err != nil {
			t.Fatal(err)
		}
		var keys []splitBy
		steps := make([]Step, len(c.Steps))
		for i, s := range c.Steps {
			steps[i] = Step{ID: uint64(i) + 1, Parent: uint64(s.Parent + 1), Start: 1e18, End: 1e18 + 1, Kind: s.Kind} //nolint:gosec // at least 0
			for scope, attrs := range map[string]map[string]any{"resource": s.Resource, "span": s.Attrs} {
				for k := range attrs {
					if by := (splitBy{Scope: scope, Key: k}); !slices.Contains(keys, by) {
						keys = append(keys, by)
					}
				}
			}
		}
		// Once as one trace, and once as three alike: the shares are the same.
		for _, times := range []int{1, 3} {
			s := NewSplits(len(keys), MaxSplitValues)
			for range times {
				tr := treeOf(slices.Clone(steps))
				s.Add(tr, func(k int, i int32) (string, bool) {
					of := c.Steps[tr.Step(i).ID-1]
					attrs := of.Attrs
					if keys[k].Scope == "resource" {
						attrs = of.Resource
					}
					v, ok := attrs[keys[k].Key].(string)
					return v, ok
				})
			}
			got := s.Best(func(k int) string { return keys[k].text() })
			if len(got) != len(c.Splits) {
				t.Errorf("%s: %+v, want %+v", filepath.Base(f), got, c.Splits)
				continue
			}
			chosen := "name"
			for i, g := range got {
				if w := c.Splits[i]; keys[g.At] != w.By || g.Values != w.Values || math.Abs(g.Score-w.Score) > 1e-9 {
					t.Errorf("%s: %d is %v %+v, want %+v", filepath.Base(f), i, keys[g.At], g, w)
				}
				if i == 0 && g.Score > 0 {
					chosen = keys[g.At].text()
				}
			}
			if chosen != c.Chosen.text() {
				t.Errorf("%s: %s is chosen, want %s", filepath.Base(f), chosen, c.Chosen.text())
			}
		}
	}
}

// Steps without a caller, and those whose caller wasn't received, are no calls; 24 values split, 25 don't.
func TestSplitCounts(t *testing.T) {
	for _, values := range []int{24, 25} {
		steps := []Step{{ID: 1, Start: 1, End: 100, Kind: Client}, {ID: 99, Parent: 77, Start: 1, End: 2, Kind: Server}}
		for i := range values {
			steps = append(steps, Step{ID: uint64(i) + 2, Parent: 1, Start: 2, End: 3, Kind: Server}) //nolint:gosec // few
		}
		tr := treeOf(steps)
		s := NewSplits(1, MaxSplitValues)
		s.Add(tr, func(_ int, i int32) (string, bool) {
			id := tr.Step(i).ID
			return strconv.FormatUint(id%uint64(values), 10), true //nolint:gosec // few
		})
		best := s.Best(func(int) string { return "x" })
		if values == 25 {
			if len(best) != 0 {
				t.Errorf("25 values split: %+v", best)
			}
			continue
		}
		// 1 and 25 have the same value, so 23 of 24 calls change it.
		if len(best) != 1 || best[0].Values != 24 || math.Abs(best[0].Score-23.0/24) > 1e-9 || best[0].Coverage != 1 {
			t.Errorf("%+v", best)
		}
	}
}

// The numbers against a count made the plain way, on made-up traces.
func TestSplitOracle(t *testing.T) {
	r := rand.New(rand.NewPCG(6, 6)) //nolint:gosec // made-up data
	for range 300 {
		s := NewSplits(2, MaxSplitValues)
		var remote, inner, far, near, has, all [2]int
		values := [2]map[string]bool{{}, {}}
		for range 1 + r.IntN(4) {
			n := 1 + r.IntN(30)
			steps, text := make([]Step, n), make([][2]string, n)
			for i := range steps {
				steps[i] = Step{ID: uint64(i) + 1, Start: 1e18 + int64(i), End: 1e18 + 1000, Kind: uint8(r.IntN(6))} //nolint:gosec // few
				if i > 0 {
					steps[i].Parent = uint64(r.IntN(i)) + 1 //nolint:gosec // few
				}
				for k := range 2 {
					if r.IntN(20) > 0 {
						text[i][k] = string(rune('a' + r.IntN(2+k))) //nolint:gosec // few
					}
				}
			}
			for k := range 2 {
				for i, st := range steps {
					all[k]++
					if text[i][k] != "" {
						has[k]++
						values[k][text[i][k]] = true
					}
					if st.Parent == 0 {
						continue
					}
					p := steps[st.Parent-1]
					changed := text[i][k] != "" && text[st.Parent-1][k] != "" && text[i][k] != text[st.Parent-1][k]
					if (p.Kind == Client || p.Kind == Producer) && (st.Kind == Server || st.Kind == Consumer) {
						remote[k]++
						if changed {
							far[k]++
						}
					} else {
						inner[k]++
						if changed {
							near[k]++
						}
					}
				}
			}
			tr := treeOf(steps)
			s.Add(tr, func(k int, i int32) (string, bool) {
				v := text[tr.Step(i).ID-1][k]
				return v, v != ""
			})
		}
		got := map[int]Split{}
		for _, b := range s.Best(func(k int) string { return strconv.Itoa(k) }) {
			got[b.At] = b
		}
		for k := range 2 {
			b, there := got[k]
			if want := len(values[k]) >= 2 && float64(has[k]) >= 0.9*float64(all[k]); want != there {
				t.Fatalf("attribute %d splits: %v, want %v", k, there, want)
			}
			want := share(far[k], remote[k]) - share(near[k], inner[k])
			if there && (math.Abs(b.Score-want) > 1e-9 || b.Values != len(values[k])) {
				t.Fatalf("%+v, want a score of %v and %d values", b, want, len(values[k]))
			}
		}
	}
}
