package tracefacts

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"testing"
	"time"
)

type laneAndName struct{ lane, name string }

// unit:held-parity (T23-045): the list names who the sentence of the page names, or nobody.
func TestHolderFixtures(t *testing.T) {
	files, _ := filepath.Glob("../../../wire/fixtures/trace-held/*.json")
	if len(files) != 29 {
		t.Fatalf("%d examples", len(files))
	}
	said := regexp.MustCompile(`^(\S+) held this (?:request|trace|part of a trace) for ([\d.]+) (ms|s) of ([\d.]+) (ms|s), in (.+?)\.(?: |$)`)
	length := func(n, unit string) float64 {
		d, err := time.ParseDuration(n + unit)
		if err != nil {
			t.Fatal(err)
		}
		return d.Seconds()
	}
	nobody := 0
	for _, f := range files {
		b, err := os.ReadFile(f) //nolint:gosec // a fixture
		if err != nil {
			t.Fatal(err)
		}
		var c heldCase
		var more struct {
			Steps  []struct{ Lane string }
			Expect struct{ Sentence string }
		}
		if err := json.Unmarshal(b, &c); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(b, &more); err != nil {
			t.Fatal(err)
		}
		tr := treeOf(c.steps(t))
		who, share, ok := Holder(tr.Path(), func(i int32) laneAndName {
			at := tr.Step(i).ID - 1
			return laneAndName{more.Steps[at].Lane, c.Steps[at].Name}
		})
		m := said.FindStringSubmatch(more.Expect.Sentence)
		if m == nil {
			nobody++
			if ok {
				t.Errorf("%s: %v is named, but the page says %q", filepath.Base(f), who, more.Expect.Sentence)
			}
			continue
		}
		want := length(m[2], m[3]) / length(m[4], m[5])
		if !ok || who != (laneAndName{m[1], m[6]}) || math.Abs(share-want) > 0.01 {
			t.Errorf("%s: %v with %v, %t; the page says %q", filepath.Base(f), who, share, ok, more.Expect.Sentence)
		}
	}
	if nobody != 7 {
		t.Errorf("nobody is named in %d examples", nobody)
	}
}

// Both sides of each limit.
func TestHolderLimits(t *testing.T) {
	for _, x := range []struct {
		name string
		path []Stretch
		who  string // "" is nobody
	}{
		{"a quarter", []Stretch{{0, 0, 25, 0}, {1, 25, 45, 0}, {2, 45, 65, 0}, {3, 65, 85, 0}, {4, 85, 100, 0}}, "0"},
		{"less than a quarter", []Stretch{{0, 0, 24, 0}, {1, 24, 45, 0}, {2, 45, 65, 0}, {3, 65, 85, 0}, {4, 85, 100, 0}}, ""},
		{"half of it unsure", []Stretch{{0, 0, 100, 50}}, "0"},
		{"over half of it unsure", []Stretch{{0, 0, 100, 51}}, ""},
		{"several beginnings, the time between as long", []Stretch{{0, 0, 40, 0}, {-1, 40, 100, 40}}, ""},
		{"several beginnings, the time between shorter", []Stretch{{0, 0, 40, 0}, {-1, 40, 100, 39}}, "0"},
		{"several beginnings, nothing unsure", []Stretch{{0, 0, 40, 0}, {-1, 40, 100, 0}}, "0"},
		{"only the time between", []Stretch{{-1, 0, 100, 10}}, ""},
		{"two pieces of one", []Stretch{{0, 0, 30, 0}, {1, 30, 70, 0}, {10, 70, 100, 0}}, "0"},
		{"equally long: the first step", []Stretch{{3, 0, 50, 0}, {1, 50, 100, 0}}, "1"},
		{"no length", []Stretch{{0, 5, 5, 0}}, ""},
		{"nothing", nil, ""},
	} {
		who, share, ok := Holder(x.path, func(i int32) string { return strconv.Itoa(int(i % 10)) })
		if ok != (x.who != "") || who != x.who || !ok && share != 0 {
			t.Errorf("%s: %q, %v, %t", x.name, who, share, ok)
		}
	}
}
