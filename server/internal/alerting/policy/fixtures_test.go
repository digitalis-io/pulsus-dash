package policy

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"testing"
)

// FixturesDir is the captured routing corpus (wire/fixtures/routing).
const FixturesDir = "../../../../wire/fixtures/routing"

// FixtureExpect is one expected match of a fixture case.
type FixtureExpect struct {
	Ref              string            `json:"ref"`
	RouteNames       []string          `json:"routeNames"`
	GroupLabels      map[string]string `json:"groupLabels"`
	GroupWaitMs      int64             `json:"groupWaitMs"`
	GroupIntervalMs  int64             `json:"groupIntervalMs"`
	RepeatIntervalMs int64             `json:"repeatIntervalMs"`
}

// Fixture is one corpus file.
type Fixture struct {
	Source string          `json:"source"`
	Tree   json.RawMessage `json:"tree"`
	Cases  []struct {
		Labels map[string]string `json:"labels"`
		// Active and InhibitedBy are an inhibition case's sources and the first inhibiting
		// rule's name (#635; null: not inhibited).
		Active      []map[string]string `json:"active"`
		InhibitedBy *string             `json:"inhibitedBy"`
		Expect      []FixtureExpect     `json:"expect"`
	} `json:"cases"`
}

func loadFixtures(t *testing.T) map[string]Fixture {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(FixturesDir, "*.json"))
	if err != nil || len(files) < 12 {
		t.Fatalf("fixtures: %v (%d files, want at least 12)", err, len(files))
	}
	out := map[string]Fixture{}
	for _, f := range files {
		b, err := os.ReadFile(f) //nolint:gosec // the repository's fixtures
		if err != nil {
			t.Fatal(err)
		}
		var fx Fixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatalf("%s: %v", f, err)
		}
		out[filepath.Base(f)] = fx
	}
	return out
}

// namesOf is a node's route names below the root.
func namesOf(c *Compiled, n *Node) []string {
	out := []string{}
	for _, id := range n.Path[1:] {
		x, _ := c.Node(id)
		out = append(out, x.Name)
	}
	return out
}

// FixtureSources are a case's active alerts as inhibition sources, keyed by their index.
func FixtureSources(active []map[string]string) []Source {
	out := make([]Source, 0, len(active))
	for i, a := range active {
		var k [24]byte
		k[23] = byte(i + 1)
		out = append(out, Source{Key: k, Labels: a})
	}
	return out
}

// TestRoutingFixtures (R1-13, #635): every captured case routes to exactly its expected matches,
// in order: the receiver reference, the route names, the group labels and the timings; an
// inhibition case is inhibited by exactly its expected rule over its sources.
func TestRoutingFixtures(t *testing.T) {
	cases := 0
	for name, fx := range loadFixtures(t) {
		if fx.Source != "captured" {
			t.Errorf("%s: source %q", name, fx.Source)
		}
		tr, fe := ParseTree(fx.Tree)
		if fe != nil {
			t.Fatalf("%s: parse: %v", name, fe)
		}
		c, fe := Compile(tr, 1)
		if fe != nil {
			t.Fatalf("%s: compile: %v", name, fe)
		}
		for i, cs := range fx.Cases {
			cases++
			if cs.Active != nil || cs.InhibitedBy != nil {
				got := c.Inhibits(cs.Labels, c.Sources(FixtureSources(cs.Active)))
				switch {
				case cs.InhibitedBy == nil && got != nil:
					t.Errorf("%s case %d: inhibited by %s, want none", name, i, got.RuleName)
				case cs.InhibitedBy != nil && (got == nil || got.RuleName != *cs.InhibitedBy):
					t.Errorf("%s case %d: inhibited by %+v, want %s", name, i, got, *cs.InhibitedBy)
				}
			}
			got := c.Route(cs.Labels).Matches
			if len(got) != len(cs.Expect) {
				t.Errorf("%s case %d: %d matches, want %d", name, i, len(got), len(cs.Expect))
				continue
			}
			for j, m := range got {
				w := cs.Expect[j]
				ok := m.Ref == w.Ref && slices.Equal(namesOf(c, m.Node), w.RouteNames) && maps.Equal(m.GroupLabels, w.GroupLabels) &&
					m.Node.Timing.GroupWait.Milliseconds() == w.GroupWaitMs && m.Node.Timing.GroupInterval.Milliseconds() == w.GroupIntervalMs &&
					m.Node.Timing.RepeatInterval.Milliseconds() == w.RepeatIntervalMs
				if !ok {
					t.Errorf("%s case %d match %d: got ref %s names %v labels %v timing %v; want %+v", name, i, j, m.Ref, namesOf(c, m.Node),
						m.GroupLabels, m.Node.Timing, w)
				}
			}
		}
	}
	if cases < 150 {
		t.Errorf("%d cases, want at least 150", cases)
	}
}

// TestFixturesNotGenerated (R1-13): each fixture's SHA-256 is the one recorded in the README
// when it was captured, and every file is listed.
func TestFixturesNotGenerated(t *testing.T) {
	readme, err := os.ReadFile(filepath.Join(FixturesDir, "README.md"))
	if err != nil {
		t.Fatal(err)
	}
	listed := map[string]string{}
	for _, m := range regexp.MustCompile("(?m)^\\| `([^`]+\\.json)` \\| `([0-9a-f]{64})` \\|$").FindAllStringSubmatch(string(readme), -1) {
		listed[m[1]] = m[2]
	}
	files, _ := filepath.Glob(filepath.Join(FixturesDir, "*.json"))
	if len(files) != len(listed) {
		t.Errorf("%d files, %d listed in the README", len(files), len(listed))
	}
	for _, f := range files {
		b, err := os.ReadFile(f) //nolint:gosec // the repository's fixtures
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(b)
		if got, want := hex.EncodeToString(sum[:]), listed[filepath.Base(f)]; got != want {
			t.Errorf("%s: sha256 %s, README %s", filepath.Base(f), got, want)
		}
	}
}
